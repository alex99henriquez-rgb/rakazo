import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { acpAgentRuntime } from "../../../runtime/acp/acp-runtime.js";
import { AntigravityCooldownManager } from "./antigravity-cooldown.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

describe("AntigravityCooldownManager", () => {
  it("escalates quota backoff (5m -> 15m -> 60m cap) and recovers after expiry", () => {
    let clock = 1_700_000_000_000;
    const manager = new AntigravityCooldownManager({ now: () => clock });

    const hit1 = manager.recordFailure("default", "quota");
    expect(hit1.status).toBe("cooldown");
    expect(hit1.cooldownReason).toBe("quota");
    expect(hit1.consecutiveFailures).toBe(1);
    expect(Date.parse(hit1.cooldownUntil!) - clock).toBe(5 * 60_000);
    expect(manager.isAvailable("default")).toBe(false);

    // Advance past 5m -> automatically healthy again
    clock += 5 * 60_000 + 1;
    expect(manager.getStatus("default").status).toBe("healthy");
    expect(manager.isAvailable("default")).toBe(true);

    // Second consecutive quota hit -> 15m
    const hit2 = manager.recordFailure("default", "quota");
    expect(hit2.consecutiveFailures).toBe(2);
    expect(Date.parse(hit2.cooldownUntil!) - clock).toBe(15 * 60_000);

    // Third & fourth hits -> capped at 60m
    const hit3 = manager.recordFailure("default", "quota");
    expect(Date.parse(hit3.cooldownUntil!) - clock).toBe(60 * 60_000);
    const hit4 = manager.recordFailure("default", "quota");
    expect(Date.parse(hit4.cooldownUntil!) - clock).toBe(60 * 60_000);

    // Success resets consecutive failures & cooldown
    manager.recordSuccess("default");
    expect(manager.getStatus("default")).toEqual({
      status: "healthy",
      cooldownUntil: null,
      cooldownReason: null,
      consecutiveFailures: 0,
    });
  });

  it("marks signed-out profiles as needs-reauth and clears on re-login", () => {
    const clock = 1_700_000_000_000;
    const manager = new AntigravityCooldownManager({ now: () => clock });

    const state = manager.recordFailure("cuenta-2", "signed-out");
    expect(state.status).toBe("needs-reauth");
    expect(state.cooldownReason).toBe("signed-out");
    expect(Date.parse(state.cooldownUntil!) - clock).toBe(24 * 60 * 60_000);
    expect(manager.isAvailable("cuenta-2")).toBe(false);

    manager.clearProfile("cuenta-2");
    expect(manager.isAvailable("cuenta-2")).toBe(true);
  });

  it("selects the next healthy authenticated profile and skips cooled-down profiles", () => {
    const clock = 1_700_000_000_000;
    const manager = new AntigravityCooldownManager({ now: () => clock });
    const profiles = [
      { id: "default", authenticated: true },
      { id: "cuenta-2", authenticated: true },
      { id: "cuenta-3", authenticated: false },
    ];

    expect(manager.selectNextProfile(profiles)?.id).toBe("default");
    manager.recordFailure("default", "quota");
    expect(manager.selectNextProfile(profiles)?.id).toBe("cuenta-2");
    manager.recordFailure("cuenta-2", "quota");
    expect(manager.selectNextProfile(profiles)).toBeUndefined();
  });
});

describe("acpAgentRuntime cooldown integration", () => {
  it("skips cooled-down Antigravity profiles immediately and routes straight to DeepSeek when all are cooling down", async () => {
    const clock = 1_700_000_000_000;
    const cooldown = new AntigravityCooldownManager({ now: () => clock });
    const launchedProfiles: Array<string | undefined> = [];

    const descriptor: AcpAgentDescriptor = {
      id: ANTIGRAVITY_CLI_PROVIDER_ID,
      label: "Antigravity",
      command: "node",
      notInstalled: "missing",
      async launch({ profileId }) {
        launchedProfiles.push(profileId);
        throw new Error(`429 RESOURCE_EXHAUSTED quota on ${profileId ?? "default"}`);
      },
      toolCallName: (s, t) => `${s}_${t}`,
    };

    const fallbackEvents: AgentRuntimeEvent[] = [
      { type: "text", text: "Served directly by DeepSeek" },
    ];
    const fallback: AgentRuntime = {
      describe: () => ({
        id: "pi",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
      }),
      abort: vi.fn(async () => {}),
      async *run() {
        for (const ev of fallbackEvents) yield ev;
      },
    };

    const runtime = acpAgentRuntime(fallback, descriptor, {
      accessCheck: async () => undefined,
      cooldown,
      listProfiles: async () => [
        { id: "default", authenticated: true },
        { id: "cuenta-2", authenticated: true },
      ],
    });

    const onModelChange = vi.fn(async () => {});
    const makeRequest = (runId: string) =>
      ({
        runId,
        botId: "bot-1",
        threadId: "thread-1",
        instructions: "Help Alex",
        history: [],
        tools: [],
        secrets: [],
        model: { provider: ANTIGRAVITY_CLI_PROVIDER_ID, id: "gemini-2.5-pro" },
        fallbackModels: [{ provider: "deepseek", id: "deepseek-chat" }],
        resolveFallbackModel: async (provider: string, id: string) => ({ provider, id }),
        onModelChange,
      }) as unknown as AgentRunRequest;

    // Turn 1: tries default (quota -> cooldown), rotates to cuenta-2 (quota -> cooldown), falls back to DeepSeek.
    const turn1Events: AgentRuntimeEvent[] = [];
    for await (const ev of runtime.run(makeRequest("run-1"), {})) turn1Events.push(ev);
    expect(launchedProfiles).toEqual(["default", "cuenta-2"]);
    expect(turn1Events).toEqual(fallbackEvents);
    expect(cooldown.isAvailable("default")).toBe(false);
    expect(cooldown.isAvailable("cuenta-2")).toBe(false);

    // Turn 2: both profiles are cooling down -> skips Antigravity completely (0 wasted launches!) and goes straight to DeepSeek.
    launchedProfiles.length = 0;
    const turn2Events: AgentRuntimeEvent[] = [];
    for await (const ev of runtime.run(makeRequest("run-2"), {})) turn2Events.push(ev);
    expect(launchedProfiles).toEqual([]);
    expect(turn2Events).toEqual(fallbackEvents);
  });
});
