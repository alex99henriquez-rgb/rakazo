import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../../providers/agent-cli/antigravity/provider-id.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { AcpRequestError } from "./acp-connection.js";
import { acpAgentRuntime, classifyAcpFailoverError } from "./acp-runtime.js";

describe("classifyAcpFailoverError", () => {
  it("classifies quota and signed-out errors for mid-turn failover", () => {
    expect(classifyAcpFailoverError(new Error("HTTP 429 RESOURCE_EXHAUSTED: quota exceeded"))).toBe(
      "quota",
    );
    expect(classifyAcpFailoverError(new Error("Rate limit reached for Gemini Pro"))).toBe("quota");
    expect(classifyAcpFailoverError(new AcpRequestError("session/prompt", -32000, "auth"))).toBe(
      "signed-out",
    );
    expect(classifyAcpFailoverError(new Error("Token expired / invalid_grant"))).toBe("signed-out");
    expect(classifyAcpFailoverError(new Error("unexpected socket reset"))).toBe("startup");
  });
});

describe("acpAgentRuntime quota & multi-profile failover", () => {
  it("rotates across authenticated Antigravity profiles before falling back to DeepSeek", async () => {
    const launchedProfiles: Array<string | undefined> = [];
    const descriptor: AcpAgentDescriptor = {
      id: ANTIGRAVITY_CLI_PROVIDER_ID,
      label: "Antigravity",
      command: "node",
      notInstalled: "missing",
      async launch({ profileId }) {
        launchedProfiles.push(profileId);
        // Simulate quota exhaustion on both Antigravity profiles immediately at launch.
        throw new Error(`429 RESOURCE_EXHAUSTED quota reached on ${profileId ?? "default"}`);
      },
      toolCallName: (s, t) => `${s}_${t}`,
    };

    const fallbackEvents: AgentRuntimeEvent[] = [
      { type: "text", text: "Answered by DeepSeek fallback" },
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
      listProfiles: async () => [
        { id: "default", authenticated: true },
        { id: "cuenta-2", authenticated: true },
      ],
    });

    const onModelChange = vi.fn(async () => {});
    const request = {
      runId: "run-1",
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
    } as unknown as AgentRunRequest;

    const events: AgentRuntimeEvent[] = [];
    for await (const ev of runtime.run(request, {})) {
      events.push(ev);
    }

    expect(launchedProfiles).toEqual(["default", "cuenta-2"]);
    expect(onModelChange).toHaveBeenCalledWith("deepseek", "deepseek-chat");
    expect(events).toEqual(fallbackEvents);
  });
});
