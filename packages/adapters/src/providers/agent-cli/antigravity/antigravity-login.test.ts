import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_APP_DATA_DIR } from "./antigravity-agent.js";
import {
  ANTIGRAVITY_LOGIN_REDIRECT,
  AntigravityLoginManager,
  extractAntigravityLoginLink,
  parseAntigravityCallbackInput,
} from "./antigravity-login.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-ag-login-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = 999999;
  killed = false;
  kill = vi.fn((signal?: NodeJS.Signals) => {
    this.killed = true;
    this.signalCode = signal ?? "SIGKILL";
    this.emit("exit", null, this.signalCode);
    return true;
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("extractAntigravityLoginLink", () => {
  it("extracts a valid Google OAuth link once followed by whitespace", () => {
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=${encodeURIComponent(ANTIGRAVITY_LOGIN_REDIRECT)}&response_type=code&state=st123`;
    expect(extractAntigravityLoginLink(`Open: ${authUrl}`)).toBeNull();
    expect(extractAntigravityLoginLink(`Open: ${authUrl}\n`)).toEqual({
      authorizationUrl: authUrl,
      state: "st123",
    });
  });

  it("rejects non-Google or wrong redirect_uri links", () => {
    expect(() =>
      extractAntigravityLoginLink(
        "https://evil.example/o/oauth2/auth?redirect_uri=https://antigravity.google/oauth-callback&response_type=code\n",
      ),
    ).toThrow("invalid Google sign-in link");
  });
});

describe("parseAntigravityCallbackInput", () => {
  it("accepts a full callback URL with matching state or a raw authorization code", () => {
    const cb = `${ANTIGRAVITY_LOGIN_REDIRECT}?code=4/abc123&state=st123`;
    expect(parseAntigravityCallbackInput({ state: "st123" }, cb)).toBe(cb);
    expect(parseAntigravityCallbackInput({ state: "st123" }, "4/raw-code-xyz")).toBe(
      "4/raw-code-xyz",
    );
  });

  it("rejects mismatched state or Google error responses", () => {
    expect(() =>
      parseAntigravityCallbackInput(
        { state: "st123" },
        `${ANTIGRAVITY_LOGIN_REDIRECT}?code=abc&state=wrong`,
      ),
    ).toThrow("another sign-in session");
    expect(() =>
      parseAntigravityCallbackInput(
        { state: "st123" },
        `${ANTIGRAVITY_LOGIN_REDIRECT}?error=access_denied`,
      ),
    ).toThrow("not approved");
  });
});

describe("AntigravityLoginManager", () => {
  it("captures the OAuth link, submits the pasted callback URL to stdin, and verifies auth", async () => {
    const home = useTestHome();
    const child = new FakeChild();
    let receivedLine = "";
    child.stdin.on("data", (chunk: Buffer) => {
      receivedLine += chunk.toString("utf8");
      const dir = join(home, ".rakazo-antigravity", ANTIGRAVITY_APP_DATA_DIR);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "acp_token.json"), JSON.stringify({ access_token: "live" }));
      child.exitCode = 0;
      child.emit("exit", 0, null);
    });

    const manager = new AntigravityLoginManager({
      spawnProcess: () => {
        queueMicrotask(() => {
          child.stdout.write(
            `Visit https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(ANTIGRAVITY_LOGIN_REDIRECT)}&response_type=code&state=s1\n`,
          );
        });
        return child as unknown as ChildProcess;
      },
    });

    const started = await manager.startLogin({ profileId: "default" });
    expect(started.profileId).toBe("default");
    expect(started.authorizationUrl).toContain("https://accounts.google.com/o/oauth2/v2/auth");

    const callbackUrl = `${ANTIGRAVITY_LOGIN_REDIRECT}?code=4/ok-code&state=s1`;
    const completed = await manager.submitCallback({
      sessionId: started.sessionId,
      callbackInput: callbackUrl,
    });
    expect(receivedLine.trim()).toBe(callbackUrl);
    expect(completed).toEqual({ ok: true, profileId: "default", authenticated: true });
  });

  it("cleans up pending process on timeout so no zombie leaks", async () => {
    useTestHome();
    const child = new FakeChild();
    const manager = new AntigravityLoginManager({
      loginTimeoutMs: 25,
      spawnProcess: () => {
        queueMicrotask(() => {
          child.stdout.write(
            `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(ANTIGRAVITY_LOGIN_REDIRECT)}&response_type=code&state=s2\n`,
          );
        });
        return child as unknown as ChildProcess;
      },
    });

    const started = await manager.startLogin({ profileId: "cuenta-2" });
    await new Promise((r) => setTimeout(r, 60));
    await expect(
      manager.submitCallback({
        sessionId: started.sessionId,
        callbackInput: "4/late-code",
      }),
    ).rejects.toThrow("expired");
    manager.disposeAll();
  });
});
