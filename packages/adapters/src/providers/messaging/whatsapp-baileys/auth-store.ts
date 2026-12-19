import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AuthenticationState } from "@whiskeysockets/baileys";
import { useMultiFileAuthState } from "@whiskeysockets/baileys";

const DEFAULT_ROOT_FOLDER = ".rakazo-whatsapp-qr";
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const WHATSAPP_QR_DEFAULT_ACCOUNT = "default";

/** Validates and normalizes a WhatsApp QR account identifier. */
export function normalizeWhatsappQrAccountId(accountId?: string | null): string {
  const trimmed = accountId?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed === WHATSAPP_QR_DEFAULT_ACCOUNT) return WHATSAPP_QR_DEFAULT_ACCOUNT;
  if (!ACCOUNT_ID_PATTERN.test(trimmed)) {
    throw new Error(
      "WhatsApp QR account IDs must be 1-48 lowercase letters, digits, hyphens, or underscores.",
    );
  }
  return trimmed;
}

function isPrivateDir(info: Stats): boolean {
  const uid = process.getuid?.();
  return (
    info.isDirectory() && (uid === undefined || (info.uid === uid && (info.mode & 0o077) === 0))
  );
}

async function ensurePrivateDir(dirPath: string): Promise<string> {
  try {
    await mkdir(dirPath, { mode: 0o700, recursive: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await lstat(dirPath);
  if (!isPrivateDir(info)) {
    throw new Error(
      `Make ${dirPath} a private (0700) non-symlink directory before using WhatsApp QR.`,
    );
  }
  return dirPath;
}

/**
 * Resolves and ensures a private (0700) directory for storing Baileys multi-file auth credentials
 * for a given account. Defaults to `~/.rakazo-whatsapp-qr/<accountId>` or `RAKAZO_WHATSAPP_QR_DIR`.
 */
export async function whatsappQrAuthDir(
  accountId?: string | null,
  baseDir?: string,
): Promise<string> {
  const normalized = normalizeWhatsappQrAccountId(accountId);
  const root = resolve(
    baseDir ?? process.env.RAKAZO_WHATSAPP_QR_DIR?.trim() ?? join(homedir(), DEFAULT_ROOT_FOLDER),
  );
  await ensurePrivateDir(root);
  return ensurePrivateDir(join(root, normalized));
}

/** Tightens permissions on all auth files inside a WhatsApp QR auth directory to 0600 (POSIX). */
export async function tightenWhatsappQrAuthPermissions(authDir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const entries = await readdir(authDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      await chmod(join(authDir, entry.name), 0o600).catch(() => undefined);
    }
  } catch {
    // Ignore if directory does not exist yet.
  }
}

/** Checks whether an auth directory already holds a persisted `creds.json` file. */
export async function hasWhatsappQrAuthState(authDir: string): Promise<boolean> {
  try {
    const info = await lstat(join(authDir, "creds.json"));
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/**
 * Loads Baileys multi-file auth state from a private (0700) directory and ensures `creds.json`
 * and signal key files stay mode 0600 on every save.
 */
export async function loadWhatsappQrAuthState(
  authDir: string,
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  await ensurePrivateDir(authDir);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  await tightenWhatsappQrAuthPermissions(authDir);
  return {
    state,
    saveCreds: async () => {
      await saveCreds();
      await tightenWhatsappQrAuthPermissions(authDir);
    },
  };
}

/** Removes all persisted Baileys credentials for an account on explicit logout. */
export async function wipeWhatsappQrAuthState(authDir: string): Promise<void> {
  await rm(authDir, { recursive: true, force: true });
}
