import { access, constants, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { privateProfile, privateSubProfile } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import type {
  AntigravityCooldownReason,
  AntigravityProfileStatus,
} from "./antigravity-cooldown.js";
import { antigravityCooldownManager } from "./antigravity-cooldown.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-antigravity";
const PROFILES_ROOT_DIRECTORY = ".rakazo-antigravity-profiles";

export const ANTIGRAVITY_DEFAULT_PROFILE = "default";
export const ANTIGRAVITY_APP_DATA_DIR = "antigravity-acp";
// Fixed loopback sentinel so agy 1.5.14-1.5.15 keeps tokens in each profile folder instead of
// sharing a single OS keyring entry across accounts (while 1.5.16+ honours
// AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1).
export const ANTIGRAVITY_SSH_CONNECTION = "127.0.0.1 1 127.0.0.1 22";

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const TOKEN_CANDIDATE_FILES = ["acp_token.json", "antigravity-oauth-token"] as const;

export const ANTIGRAVITY_SIGN_IN_COMMAND = `agy acp --gemini-dir "$HOME/${PROFILE_DIRECTORY}" --app-data-dir ${ANTIGRAVITY_APP_DATA_DIR} --login`;

export type AntigravityProfileInfo = {
  id: string;
  isDefault: boolean;
  authenticated: boolean;
  status: AntigravityProfileStatus;
  cooldownUntil: string | null;
  cooldownReason: AntigravityCooldownReason | null;
};

/** Validates and normalizes an Antigravity profile identifier. */
export function normalizeAntigravityProfileId(profileId?: string | null): string {
  const trimmed = profileId?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed === ANTIGRAVITY_DEFAULT_PROFILE) return ANTIGRAVITY_DEFAULT_PROFILE;
  if (!PROFILE_ID_PATTERN.test(trimmed)) {
    throw new Error(
      "Antigravity profile IDs must be 1-48 lowercase letters, digits, hyphens, or underscores.",
    );
  }
  return trimmed;
}

/** Resolves (and ensures private) the directory for an Antigravity account profile. */
export async function antigravityProfileDir(profileId?: string | null): Promise<string> {
  const normalized = normalizeAntigravityProfileId(profileId);
  if (normalized === ANTIGRAVITY_DEFAULT_PROFILE) {
    return privateProfile(PROFILE_DIRECTORY, "Antigravity");
  }
  return privateSubProfile(PROFILES_ROOT_DIRECTORY, normalized, "Antigravity");
}

/** Manual CLI sign-in command for a specific Antigravity profile. */
export function antigravitySignInCommand(profileId?: string | null): string {
  const normalized = normalizeAntigravityProfileId(profileId);
  const relDir =
    normalized === ANTIGRAVITY_DEFAULT_PROFILE
      ? `$HOME/${PROFILE_DIRECTORY}`
      : `$HOME/${PROFILES_ROOT_DIRECTORY}/${normalized}`;
  return `agy acp --gemini-dir "${relDir}" --app-data-dir ${ANTIGRAVITY_APP_DATA_DIR} --login`;
}

/**
 * Builds the isolated environment for an Antigravity CLI process so every Google account profile
 * uses its own file-backed token storage without colliding in an OS keyring (and works headlessly
 * on a Linux VPS).
 */
export function antigravityLaunchEnv(
  profileDir: string,
  env: Record<string, string>,
): Record<string, string> {
  const cliBinDir = join(homedir(), ".antigravity", "antigravity", "bin");
  const pathKey =
    process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const currentPath = env[pathKey] ?? "";
  const parts = currentPath.split(delimiter).filter(Boolean);
  const withPath = parts.includes(cliBinDir)
    ? env
    : { ...env, [pathKey]: [...parts, cliBinDir].join(delimiter) };
  return {
    ...withPath,
    GEMINI_HOME: profileDir,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    SSH_CONNECTION: ANTIGRAVITY_SSH_CONNECTION,
  };
}

/** Checks whether a profile directory has a readable, non-empty Antigravity OAuth token file. */
export async function isAntigravityProfileAuthenticated(profileDir: string): Promise<boolean> {
  const appDataDir = join(profileDir, ANTIGRAVITY_APP_DATA_DIR);
  for (const filename of TOKEN_CANDIDATE_FILES) {
    const tokenPath = join(appDataDir, filename);
    try {
      const info = await stat(tokenPath);
      if (!info.isFile() || info.size <= 0 || info.size > 1024 * 1024) continue;
      await access(tokenPath, constants.R_OK);
      return true;
    } catch {
      // Try next token filename candidate.
    }
  }
  return false;
}

/** Lists the default Antigravity profile plus any named multi-account profiles on this host. */
function withCooldownStatus(
  id: string,
  isDefault: boolean,
  authenticated: boolean,
): AntigravityProfileInfo {
  const cd = antigravityCooldownManager.getStatus(id);
  return {
    id,
    isDefault,
    authenticated,
    status: cd.status,
    cooldownUntil: cd.cooldownUntil,
    cooldownReason: cd.cooldownReason,
  };
}

export async function listAntigravityProfiles(): Promise<AntigravityProfileInfo[]> {
  const defaultDir = join(homedir(), PROFILE_DIRECTORY);
  const profiles: AntigravityProfileInfo[] = [
    withCooldownStatus(
      ANTIGRAVITY_DEFAULT_PROFILE,
      true,
      await isAntigravityProfileAuthenticated(defaultDir),
    ),
  ];
  const rootDir = join(homedir(), PROFILES_ROOT_DIRECTORY);
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isDirectory() && PROFILE_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .filter((name) => name !== ANTIGRAVITY_DEFAULT_PROFILE)
      .sort();
    for (const id of names) {
      profiles.push(
        withCooldownStatus(id, false, await isAntigravityProfileAuthenticated(join(rootDir, id))),
      );
    }
  } catch {
    // Profiles root does not exist yet — only the default profile is present.
  }
  return profiles;
}

/** Creates (or returns) a private named Antigravity account profile directory. */
export async function createAntigravityProfile(profileId: string): Promise<AntigravityProfileInfo> {
  const normalized = normalizeAntigravityProfileId(profileId);
  const dir = await antigravityProfileDir(normalized);
  return withCooldownStatus(
    normalized,
    normalized === ANTIGRAVITY_DEFAULT_PROFILE,
    await isAntigravityProfileAuthenticated(dir),
  );
}

/** Deletes a named Antigravity account profile directory (the default profile cannot be deleted). */
export async function deleteAntigravityProfile(profileId: string): Promise<void> {
  const normalized = normalizeAntigravityProfileId(profileId);
  if (normalized === ANTIGRAVITY_DEFAULT_PROFILE) {
    throw new Error("The default Antigravity profile cannot be deleted.");
  }
  const dir = join(homedir(), PROFILES_ROOT_DIRECTORY, normalized);
  await rm(dir, { recursive: true, force: true });
  antigravityCooldownManager.clearProfile(normalized);
}

/**
 * The operator signs in through `agy acp --login` (or remote OAuth paste-back from the Rakazo
 * UI) using the same isolated profile directory as the bots. Every session turns off the CLI's
 * built-in tools, loads Rakazo's tool server up front so its calls carry the server's name, and
 * appends Rakazo's instructions to the CLI's system prompt.
 */
export const antigravityAgent: AcpAgentDescriptor = {
  id: ANTIGRAVITY_CLI_PROVIDER_ID,
  label: "Antigravity",
  command: "agy",
  acceptsImages: true,
  notInstalled:
    "The Antigravity CLI is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Connect your Google account in Settings -> Models, or run \`${ANTIGRAVITY_SIGN_IN_COMMAND}\` as the user that runs the Rakazo worker.`,
  async launch({ env, profileId }) {
    const profile = await antigravityProfileDir(profileId);
    const nextEnv = antigravityLaunchEnv(profile, env);
    // The CLI advertises HTTP MCP support only with a process per session.
    return {
      args: [
        "acp",
        "--gemini-dir",
        profile,
        "--app-data-dir",
        ANTIGRAVITY_APP_DATA_DIR,
        "--process-per-session",
      ],
      env: nextEnv,
    };
  },
  sessionMeta: ({ instructions, toolServer }) => ({
    antigravity: {
      enabledTools: [],
      eagerMcpServers: toolServer ? [toolServer] : [],
      systemPrompt: { append: instructions },
    },
  }),
  toolCallName: (toolServer, tool) => `${toolServer}_${tool}`,
  // The CLI names a call in its first update's title, prefixed with its MCP server's name.
  // Newer versions also put "mcp_" before a client's server name and older ones do not; the
  // CLI updates itself, so accept both.
  reportedToolName: (update) => {
    const name =
      typeof update.name === "string"
        ? update.name
        : update.sessionUpdate === "tool_call" && typeof update.title === "string"
          ? update.title
          : undefined;
    return name?.replace(/^mcp_/, "");
  },
};
