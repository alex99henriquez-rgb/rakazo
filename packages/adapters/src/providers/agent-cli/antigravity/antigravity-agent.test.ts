import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import {
  ANTIGRAVITY_APP_DATA_DIR,
  ANTIGRAVITY_SSH_CONNECTION,
  antigravityAgent,
  createAntigravityProfile,
  deleteAntigravityProfile,
  isAntigravityProfileAuthenticated,
  listAntigravityProfiles,
  normalizeAntigravityProfileId,
} from "./antigravity-agent.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-antigravity-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("antigravityAgent", () => {
  it("turns off every built-in tool and adds Rakazo's instructions to each session", () => {
    expect(
      antigravityAgent.sessionMeta?.({ instructions: "You are Pip.", toolServer: "rakazo" }),
    ).toEqual({
      antigravity: {
        enabledTools: [],
        eagerMcpServers: ["rakazo"],
        systemPrompt: { append: "You are Pip." },
      },
    });
    // A turn without tools has no tool server for the CLI to load.
    expect(antigravityAgent.sessionMeta?.({ instructions: "You are Pip." })).toMatchObject({
      antigravity: { eagerMcpServers: [] },
    });
  });

  it("recognizes a call to Rakazo's tools with or without the CLI's mcp_ prefix", () => {
    const reported = (title: string) =>
      antigravityAgent.reportedToolName?.({ sessionUpdate: "tool_call", title });
    const askUser = antigravityAgent.toolCallName("rakazo", "ask_user");

    expect(reported("mcp_rakazo_ask_user")).toBe(askUser);
    expect(reported("rakazo_ask_user")).toBe(askUser);
    // The CLI's own tools keep their names, so the runtime still refuses them.
    expect(reported("run_command")).toBe("run_command");
  });

  it("starts the CLI with an isolated file-backed profile and HTTP MCP support", async () => {
    const operatorHome = useTestHome();
    const env = { PATH: "/usr/bin", HOME: operatorHome };

    const launch = await antigravityAgent.launch({
      files: operatorHome,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env,
    });
    const profile = join(operatorHome, ".rakazo-antigravity");
    const cliBinDir = join(operatorHome, ".antigravity", "antigravity", "bin");
    expect(launch).toEqual({
      args: [
        "acp",
        "--gemini-dir",
        profile,
        "--app-data-dir",
        ANTIGRAVITY_APP_DATA_DIR,
        "--process-per-session",
      ],
      env: {
        PATH: `/usr/bin${delimiter}${cliBinDir}`,
        HOME: operatorHome,
        GEMINI_HOME: profile,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        SSH_CONNECTION: ANTIGRAVITY_SSH_CONNECTION,
      },
    });
    expect(readdirSync(profile)).toEqual([]);
  });

  it("supports isolated named multi-account profiles", async () => {
    const home = useTestHome();
    const created = await createAntigravityProfile("Cuenta-2");
    expect(created).toEqual({
      id: "cuenta-2",
      isDefault: false,
      authenticated: false,
      status: "healthy",
      cooldownUntil: null,
      cooldownReason: null,
    });

    const launch = await antigravityAgent.launch({
      files: home,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin", HOME: home },
      profileId: "cuenta-2",
    });
    const expectedDir = join(home, ".rakazo-antigravity-profiles", "cuenta-2");
    expect(launch.args).toContain(expectedDir);
    expect(launch.env.GEMINI_HOME).toBe(expectedDir);

    // Writing a token marks only that profile authenticated.
    const appData = join(expectedDir, ANTIGRAVITY_APP_DATA_DIR);
    mkdirSync(appData, { recursive: true });
    writeFileSync(join(appData, "acp_token.json"), JSON.stringify({ access_token: "ok" }));
    expect(await isAntigravityProfileAuthenticated(expectedDir)).toBe(true);

    const listed = await listAntigravityProfiles();
    expect(listed).toEqual([
      {
        id: "default",
        isDefault: true,
        authenticated: false,
        status: "healthy",
        cooldownUntil: null,
        cooldownReason: null,
      },
      {
        id: "cuenta-2",
        isDefault: false,
        authenticated: true,
        status: "healthy",
        cooldownUntil: null,
        cooldownReason: null,
      },
    ]);

    await deleteAntigravityProfile("cuenta-2");
    expect(await listAntigravityProfiles()).toEqual([
      {
        id: "default",
        isDefault: true,
        authenticated: false,
        status: "healthy",
        cooldownUntil: null,
        cooldownReason: null,
      },
    ]);
  });

  it("rejects invalid profile ids and deleting default", async () => {
    useTestHome();
    expect(() => normalizeAntigravityProfileId("../evil")).toThrow();
    await expect(deleteAntigravityProfile("default")).rejects.toThrow("cannot be deleted");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-antigravity");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        antigravityAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
      ).rejects.toThrow("private directory before using Antigravity");
    },
  );

  it("refuses a profile that redirects to another directory", async () => {
    const home = useTestHome();
    const target = join(home, "another-profile");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(home, ".rakazo-antigravity"), "junction");

    await expect(
      antigravityAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
    ).rejects.toThrow("private directory before using Antigravity");
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: ANTIGRAVITY_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "gemini-model",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(ANTIGRAVITY_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
