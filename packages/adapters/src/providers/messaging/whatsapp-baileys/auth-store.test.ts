import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hasWhatsappQrAuthState,
  normalizeWhatsappQrAccountId,
  tightenWhatsappQrAuthPermissions,
  whatsappQrAuthDir,
  wipeWhatsappQrAuthState,
} from "./auth-store.js";

let tempRoot: string | undefined;

function makeTempRoot(): string {
  tempRoot = mkdtempSync(join(tmpdir(), "rakazo-wa-qr-auth-"));
  return tempRoot;
}

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("whatsapp-baileys auth-store", () => {
  it("normalizes and validates account IDs", () => {
    expect(normalizeWhatsappQrAccountId(undefined)).toBe("default");
    expect(normalizeWhatsappQrAccountId("Personal_1")).toBe("personal_1");
    expect(() => normalizeWhatsappQrAccountId("../escape")).toThrow();
  });

  it("creates private 0700 directories, tightens creds to 0600, and wipes cleanly on logout", async () => {
    const baseDir = join(makeTempRoot(), "wa-store");
    const dir = await whatsappQrAuthDir("default", baseDir);

    if (process.platform !== "win32") {
      expect(statSync(baseDir).mode & 0o777).toBe(0o700);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(await hasWhatsappQrAuthState(dir)).toBe(false);

    const credsPath = join(dir, "creds.json");
    writeFileSync(credsPath, JSON.stringify({ me: { id: "50370001111@s.whatsapp.net" } }));
    if (process.platform !== "win32") chmodSync(credsPath, 0o644);

    await tightenWhatsappQrAuthPermissions(dir);
    if (process.platform !== "win32") {
      expect(statSync(credsPath).mode & 0o777).toBe(0o600);
    }
    expect(await hasWhatsappQrAuthState(dir)).toBe(true);

    await wipeWhatsappQrAuthState(dir);
    expect(await hasWhatsappQrAuthState(dir)).toBe(false);
  });

  it("rejects symlinked auth directories", async () => {
    const rootDir = makeTempRoot();
    const target = join(rootDir, "real-dir");
    mkdirSync(target, { mode: 0o700 });
    const symlinkBase = join(rootDir, "link-store");
    symlinkSync(target, symlinkBase, "junction");

    await expect(whatsappQrAuthDir("default", symlinkBase)).rejects.toThrow(
      "private (0700) non-symlink directory",
    );
  });
});
