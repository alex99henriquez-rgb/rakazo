import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ConnectionSetupError } from "@rakazo/contracts";
import { cliEnv, stopProcessTree } from "../../../cli-models/cli-process.js";
import {
  ANTIGRAVITY_APP_DATA_DIR,
  antigravityLaunchEnv,
  antigravityProfileDir,
  isAntigravityProfileAuthenticated,
  normalizeAntigravityProfileId,
} from "./antigravity-agent.js";
import { antigravityCooldownManager } from "./antigravity-cooldown.js";

export const ANTIGRAVITY_LOGIN_REDIRECT = "https://antigravity.google/oauth-callback";

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;
const LINK_WAIT_TIMEOUT_MS = 20_000;
const SUBMIT_TIMEOUT_MS = 60_000;
const MAX_LINK_CHARS = 16_384;
const MAX_OUTPUT_BEFORE_LINK = 64 * 1024;
const MAX_CODE_CHARS = 2_048;
const MAX_PASTED_ADDRESS_CHARS = 16_384;

export type SpawnLoginProcess = (
  command: string,
  args: readonly string[],
  options: { env: Record<string, string> },
) => ChildProcess;

export type StartedAntigravityLogin = {
  sessionId: string;
  profileId: string;
  authorizationUrl: string;
  expiresAt: string;
};

export type CompletedAntigravityLogin = {
  ok: true;
  profileId: string;
  authenticated: boolean;
};

/**
 * Builds the CLI arguments for headless Antigravity login on an isolated profile directory.
 * With piped stdio, `agy acp --login` prints Google's authorization URL and reads one line from
 * stdin (the authorization code or the full callback URL) without opening a browser.
 */
export function antigravityLoginArgs(profileDir: string): string[] {
  return ["acp", "--login", "--gemini-dir", profileDir, "--app-data-dir", ANTIGRAVITY_APP_DATA_DIR];
}

/**
 * Extracts and validates Google's OAuth authorization URL from the Antigravity CLI's output.
 * Returns null while no full URL has been printed yet; throws ConnectionSetupError if the printed
 * URL is not a valid Google OAuth authorization link for Antigravity.
 */
export function extractAntigravityLoginLink(
  output: string,
): { authorizationUrl: string; state: string | null } | null {
  const match = /https?:\/\/\S+(?=[\s\r\n]|$)/u.exec(output);
  if (!match) return null;
  // Require whitespace/newline after the URL so we never return a half-chunked link.
  const endIndex = match.index + match[0].length;
  if (endIndex === output.length) return null;
  const token = match[0];
  if (token.length > MAX_LINK_CHARS) {
    throw new ConnectionSetupError("Antigravity returned an invalid Google sign-in link.");
  }
  let url: URL;
  try {
    url = new URL(token);
  } catch {
    throw new ConnectionSetupError("Antigravity returned an invalid Google sign-in link.");
  }
  const state = url.searchParams.get("state");
  if (
    url.origin !== "https://accounts.google.com" ||
    !url.pathname.startsWith("/o/oauth2/") ||
    url.username ||
    url.password ||
    url.hash ||
    url.searchParams.getAll("redirect_uri").length !== 1 ||
    url.searchParams.get("redirect_uri") !== ANTIGRAVITY_LOGIN_REDIRECT ||
    url.searchParams.getAll("response_type").length !== 1 ||
    url.searchParams.get("response_type") !== "code" ||
    (state !== null && (state.length > 512 || /\s/u.test(state)))
  ) {
    throw new ConnectionSetupError("Antigravity returned an invalid Google sign-in link.");
  }
  return { authorizationUrl: token, state };
}

/**
 * Validates the user's pasted callback URL or authorization code and returns the exact single line
 * to hand to `agy acp --login` on stdin.
 */
export function parseAntigravityCallbackInput(
  pending: { state: string | null },
  pasted: string,
): string {
  const text = pasted.trim();
  if (!text || /[\r\n\0]/u.test(text)) {
    throw new ConnectionSetupError(
      "Paste the authorization code, or the full URL of the page Google ended on.",
    );
  }
  if (!/^https?:\/\//iu.test(text)) {
    if (text.length > MAX_CODE_CHARS || !/^[\w./~+=%-]+$/u.test(text)) {
      throw new ConnectionSetupError(
        "That does not look like an authorization code. Paste the code Google shows, or the callback page's full URL.",
      );
    }
    return text;
  }
  if (text.length > MAX_PASTED_ADDRESS_CHARS) {
    throw new ConnectionSetupError("The pasted callback URL is too long.");
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ConnectionSetupError(
      "Paste the full URL of the page Google ended on, or just the authorization code.",
    );
  }
  const expected = new URL(ANTIGRAVITY_LOGIN_REDIRECT);
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.pathname ||
    url.username ||
    url.password
  ) {
    throw new ConnectionSetupError(
      "That URL is not Google's Antigravity callback page. Paste the code Google shows, or the full callback URL.",
    );
  }
  if (url.searchParams.has("error")) {
    throw new ConnectionSetupError("Google sign-in was not approved. Start sign-in again.");
  }
  const codes = url.searchParams.getAll("code");
  if (codes.length !== 1 || !codes[0]) {
    throw new ConnectionSetupError(
      "That URL has no authorization code. Paste the full callback URL after Google finishes.",
    );
  }
  const states = url.searchParams.getAll("state");
  if (
    states.length > 1 ||
    (states.length === 1 && pending.state !== null && states[0] !== pending.state)
  ) {
    throw new ConnectionSetupError(
      "That URL belongs to another sign-in session. Start sign-in again.",
    );
  }
  return text;
}

interface PendingLoginSession {
  sessionId: string;
  profileId: string;
  profileDir: string;
  state: string | null;
  child: ChildProcess;
  expiresAt: number;
  submitted: boolean;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  timer: ReturnType<typeof setTimeout>;
}

function defaultSpawnLogin(
  command: string,
  args: readonly string[],
  options: { env: Record<string, string> },
): ChildProcess {
  return spawn(command, [...args], {
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

/**
 * Manages headless remote Google OAuth sessions for Antigravity CLI profiles without requiring SSH
 * or a browser on the VPS. Ensures every spawned CLI process is stopped on completion, timeout,
 * cancellation, or error so no zombie processes leak.
 */
export class AntigravityLoginManager {
  private readonly sessions = new Map<string, PendingLoginSession>();
  private readonly spawnProcess: SpawnLoginProcess;
  private readonly loginTimeoutMs: number;
  private readonly linkWaitTimeoutMs: number;
  private readonly submitTimeoutMs: number;
  private readonly checkAuth: (profileDir: string) => Promise<boolean>;

  constructor(
    options: {
      spawnProcess?: SpawnLoginProcess;
      loginTimeoutMs?: number;
      linkWaitTimeoutMs?: number;
      submitTimeoutMs?: number;
      checkAuth?: (profileDir: string) => Promise<boolean>;
    } = {},
  ) {
    this.spawnProcess = options.spawnProcess ?? defaultSpawnLogin;
    this.loginTimeoutMs = options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
    this.linkWaitTimeoutMs = options.linkWaitTimeoutMs ?? LINK_WAIT_TIMEOUT_MS;
    this.submitTimeoutMs = options.submitTimeoutMs ?? SUBMIT_TIMEOUT_MS;
    this.checkAuth = options.checkAuth ?? isAntigravityProfileAuthenticated;
  }

  async startLogin(
    options: { profileId?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
  ): Promise<StartedAntigravityLogin> {
    const profileId = normalizeAntigravityProfileId(options.profileId);
    const profileDir = await antigravityProfileDir(profileId);

    // Replace any existing pending login for this profile.
    for (const [id, existing] of this.sessions) {
      if (existing.profileId === profileId) {
        this.cleanupSession(id);
      }
    }

    const args = antigravityLoginArgs(profileDir);
    const env = antigravityLaunchEnv(profileDir, cliEnv(options.env ?? process.env));
    const child = this.spawnProcess("agy", args, { env });

    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }>((resolve) => {
      let settled = false;
      const done = (result: {
        code: number | null;
        signal: NodeJS.Signals | null;
        error?: Error;
      }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      child.once("error", (error) => done({ code: null, signal: null, error }));
      child.once("exit", (code, signal) => done({ code, signal }));
    });

    const link = await this.waitForLoginLink(child, exited, options.signal).catch((error) => {
      stopProcessTree(child);
      throw error;
    });

    const sessionId = randomUUID();
    const expiresAt = Date.now() + this.loginTimeoutMs;
    const timer = setTimeout(() => {
      this.cleanupSession(sessionId);
    }, this.loginTimeoutMs);
    timer.unref?.();

    const session: PendingLoginSession = {
      sessionId,
      profileId,
      profileDir,
      state: link.state,
      child,
      expiresAt,
      submitted: false,
      exited,
      timer,
    };
    this.sessions.set(sessionId, session);

    void exited.then(() => {
      if (this.sessions.get(sessionId) === session && !session.submitted) {
        this.cleanupSession(sessionId);
      }
    });

    return {
      sessionId,
      profileId,
      authorizationUrl: link.authorizationUrl,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async submitCallback(options: {
    sessionId: string;
    callbackInput: string;
    signal?: AbortSignal;
  }): Promise<CompletedAntigravityLogin> {
    const session = this.sessions.get(options.sessionId);
    if (!session) {
      throw new ConnectionSetupError("This Google sign-in session expired. Start sign-in again.");
    }
    if (Date.now() > session.expiresAt) {
      this.cleanupSession(options.sessionId);
      throw new ConnectionSetupError("This Google sign-in session expired. Start sign-in again.");
    }
    if (session.submitted) {
      throw new ConnectionSetupError(
        "The sign-in code was already submitted. Wait for Google to finish.",
      );
    }

    const line = parseAntigravityCallbackInput({ state: session.state }, options.callbackInput);
    session.submitted = true;

    try {
      const stdin = session.child.stdin;
      if (!stdin || stdin.destroyed) {
        throw new ConnectionSetupError("Google sign-in process closed early. Start sign-in again.");
      }
      await new Promise<void>((resolve, reject) => {
        stdin.write(`${line}\n`, "utf8", (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      stdin.end();

      const result = await this.waitWithTimeout(
        session.exited,
        this.submitTimeoutMs,
        options.signal,
        "Timed out waiting for Antigravity to finish Google sign-in. Start sign-in again.",
      );

      if (result.error) {
        throw new ConnectionSetupError(`Antigravity sign-in failed: ${result.error.message}`);
      }
      if (result.code !== 0) {
        throw new ConnectionSetupError(
          "Google sign-in failed in Antigravity CLI. Start sign-in again.",
        );
      }

      const authenticated = await this.checkAuth(session.profileDir);
      if (authenticated) {
        antigravityCooldownManager.clearProfile(session.profileId);
      }
      return { ok: true, profileId: session.profileId, authenticated };
    } finally {
      this.cleanupSession(options.sessionId);
    }
  }

  cancelLogin(sessionId: string): void {
    this.cleanupSession(sessionId);
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.cleanupSession(id);
    }
  }

  private cleanupSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    clearTimeout(session.timer);
    stopProcessTree(session.child);
  }

  private waitForLoginLink(
    child: ChildProcess,
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>,
    signal?: AbortSignal,
  ): Promise<{ authorizationUrl: string; state: string | null }> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      let settled = false;

      const finish = (
        error: Error | null,
        link?: { authorizationUrl: string; state: string | null },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        child.stdout?.off("data", onChunk);
        child.stderr?.off("data", onChunk);
        if (error) reject(error);
        else if (link) resolve(link);
      };

      const onAbort = () =>
        finish(new ConnectionSetupError("Cancelled starting Antigravity Google sign-in."));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const timeout = setTimeout(() => {
        finish(
          new ConnectionSetupError(
            "Antigravity did not return a Google sign-in link in time. Verify that `agy` is installed on this server.",
          ),
        );
      }, this.linkWaitTimeoutMs);
      timeout.unref?.();

      const onChunk = (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (buffer.length > MAX_OUTPUT_BEFORE_LINK) {
          finish(
            new ConnectionSetupError("Antigravity did not return a valid Google sign-in link."),
          );
          return;
        }
        try {
          const link = extractAntigravityLoginLink(buffer);
          if (link) finish(null, link);
        } catch (error) {
          finish(error instanceof Error ? error : new ConnectionSetupError(String(error)));
        }
      };

      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);

      void exited.then((result) => {
        if (settled) return;
        if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          finish(
            new ConnectionSetupError(
              "The Antigravity CLI (`agy`) is not installed on this server.",
            ),
          );
          return;
        }
        // Check if the full URL was printed right before exit without a trailing newline.
        if (buffer.length > 0) {
          try {
            const link = extractAntigravityLoginLink(`${buffer}\n`);
            if (link) {
              finish(null, link);
              return;
            }
          } catch (error) {
            finish(error instanceof Error ? error : new ConnectionSetupError(String(error)));
            return;
          }
        }
        finish(
          new ConnectionSetupError(
            "Antigravity exited before returning a Google sign-in link. Start sign-in again.",
          ),
        );
      });
    });
  }

  private waitWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    timeoutMessage: string,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(value as T);
      };
      const onAbort = () => done(new ConnectionSetupError("Cancelled Google sign-in."));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => done(new ConnectionSetupError(timeoutMessage)), timeoutMs);
      timer.unref?.();
      void promise.then(
        (value) => done(null, value),
        (error) => done(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }
}

export const antigravityLoginManager = new AntigravityLoginManager();
