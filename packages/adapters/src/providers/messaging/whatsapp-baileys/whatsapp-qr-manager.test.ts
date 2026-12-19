import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthenticationState, WAMessage } from "@whiskeysockets/baileys";
import { DisconnectReason } from "@whiskeysockets/baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasWhatsappQrAuthState } from "./auth-store.js";
import type { BaileysSocketLike, WhatsappQrInboundMessage } from "./whatsapp-qr-manager.js";
import {
  extractPhoneFromJid,
  normalizeBaileysInboundMessage,
  normalizeWhatsappJid,
  WhatsappQrManager,
} from "./whatsapp-qr-manager.js";

class FakeBaileysSocket implements BaileysSocketLike {
  ev = new EventEmitter();
  user: { id?: string; name?: string } | null = null;
  sent: Array<{ jid: string; text: string }> = [];
  logout = vi.fn(async () => {});
  end = vi.fn(() => {});
  sendMessage = vi.fn(async (jid: string, content: { text: string }) => {
    this.sent.push({ jid, text: content.text });
    return { key: { id: `out-${this.sent.length}` } };
  });
}

let tempRoot: string | undefined;

function makeTempRoot(): string {
  tempRoot = mkdtempSync(join(tmpdir(), "rakazo-wa-qr-mgr-"));
  return tempRoot;
}

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  tempRoot = undefined;
});

describe("whatsapp-qr helpers", () => {
  it("extracts phone numbers and normalizes WhatsApp JIDs", () => {
    expect(extractPhoneFromJid("50370001111:12@s.whatsapp.net")).toBe("50370001111");
    expect(normalizeWhatsappJid("+503 7000-1111")).toBe("50370001111@s.whatsapp.net");
    expect(normalizeWhatsappJid("120363012345@g.us")).toBe("120363012345@g.us");
  });

  it("normalizes inbound messages and ignores status broadcasts, fromMe, and outbound echoes", () => {
    const recentOutbound = new Set(["out-1"]);
    const statusBroadcast = {
      key: { remoteJid: "status@broadcast", id: "m0", fromMe: false },
      message: { conversation: "status" },
    } as unknown as WAMessage;
    expect(normalizeBaileysInboundMessage("default", statusBroadcast, recentOutbound)).toBeNull();

    const ownEcho = {
      key: { remoteJid: "50370001111@s.whatsapp.net", id: "m1", fromMe: true },
      message: { conversation: "echo" },
    } as unknown as WAMessage;
    expect(normalizeBaileysInboundMessage("default", ownEcho, recentOutbound)).toBeNull();

    const botEcho = {
      key: { remoteJid: "50370001111@s.whatsapp.net", id: "out-1", fromMe: false },
      message: { conversation: "bot reply" },
    } as unknown as WAMessage;
    expect(normalizeBaileysInboundMessage("default", botEcho, recentOutbound)).toBeNull();

    const validDm = {
      key: { remoteJid: "50370002222@s.whatsapp.net", id: "in-1", fromMe: false },
      pushName: "Alex",
      messageTimestamp: 1700000000,
      message: { extendedTextMessage: { text: "Hola desde WhatsApp" } },
    } as unknown as WAMessage;
    expect(normalizeBaileysInboundMessage("default", validDm, recentOutbound)).toEqual({
      accountId: "default",
      id: "in-1",
      chatJid: "50370002222@s.whatsapp.net",
      senderJid: "50370002222@s.whatsapp.net",
      senderPhone: "50370002222",
      pushName: "Alex",
      text: "Hola desde WhatsApp",
      isGroup: false,
      timestamp: 1700000000000,
    });
  });
});

describe("WhatsappQrManager", () => {
  it("handles QR generation, connection open, inbound messages, outbound sendText, and logout wipe", async () => {
    const baseDir = join(makeTempRoot(), "wa-qr");
    const sockets: FakeBaileysSocket[] = [];
    const manager = new WhatsappQrManager({
      baseDir,
      loadAuthState: async (authDir) => {
        writeFileSync(join(authDir, "creds.json"), JSON.stringify({ ok: true }));
        return {
          state: {} as AuthenticationState,
          saveCreds: async () => {},
        };
      },
      createSocket: async () => {
        const sock = new FakeBaileysSocket();
        sockets.push(sock);
        return sock;
      },
      renderQrDataUrl: async (qr) => `data:image/png;base64,qr-${qr}`,
      reconnect: { baseDelayMs: 10, restartRequiredDelayMs: 10, maxAttempts: 2 },
    });

    const received: WhatsappQrInboundMessage[] = [];
    manager.onInboundMessage((msg) => received.push(msg));

    await manager.startLogin("default");
    const sock = sockets[0]!;

    // Emit QR code
    sock.ev.emit("connection.update", { qr: "RAW_QR_TOKEN" });
    await new Promise((r) => setTimeout(r, 15));
    expect(manager.getStatus("default")).toMatchObject({
      status: "qr_ready",
      qr: "RAW_QR_TOKEN",
      qrDataUrl: "data:image/png;base64,qr-RAW_QR_TOKEN",
    });

    // Simulate successful WhatsApp link
    sock.user = { id: "50370009999:5@s.whatsapp.net", name: "Alex" };
    sock.ev.emit("connection.update", { connection: "open" });
    expect(manager.getStatus("default")).toMatchObject({
      status: "connected",
      qr: null,
      phoneNumber: "50370009999",
    });

    // Send outbound message
    const sent = await manager.sendText("default", "+503 7000-1234", "Hola!");
    expect(sent).toEqual({ ok: true, messageId: "out-1" });
    expect(sock.sent).toEqual([{ jid: "50370001234@s.whatsapp.net", text: "Hola!" }]);

    // Deliver inbound message (and verify echo ID out-1 is filtered)
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: { remoteJid: "50370001234@s.whatsapp.net", id: "out-1", fromMe: false },
          message: { conversation: "Hola!" },
        },
        {
          key: { remoteJid: "50370001234@s.whatsapp.net", id: "in-99", fromMe: false },
          pushName: "Cliente",
          message: { conversation: "Precio de pantalla" },
        },
      ],
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("Precio de pantalla");

    // Logout & wipe auth state
    await manager.disconnect("default", { wipeAuth: true });
    expect(sock.logout).toHaveBeenCalledOnce();
    expect(manager.getStatus("default").status).toBe("logged_out");
    expect(await hasWhatsappQrAuthState(join(baseDir, "default"))).toBe(false);
  });

  it("reconnects automatically on 515 restartRequired and stops/wipes on 401 loggedOut", async () => {
    const baseDir = join(makeTempRoot(), "wa-qr-reconnect");
    const sockets: FakeBaileysSocket[] = [];
    const manager = new WhatsappQrManager({
      baseDir,
      loadAuthState: async (authDir) => {
        writeFileSync(join(authDir, "creds.json"), JSON.stringify({ ok: true }));
        return { state: {} as AuthenticationState, saveCreds: async () => {} };
      },
      createSocket: async () => {
        const sock = new FakeBaileysSocket();
        sockets.push(sock);
        return sock;
      },
      renderQrDataUrl: async (qr) => `data:image/png;base64,${qr}`,
      reconnect: { baseDelayMs: 10, restartRequiredDelayMs: 10, maxAttempts: 3 },
    });

    await manager.startLogin("default");
    expect(sockets).toHaveLength(1);

    // Trigger post-pairing 515 restart -> should open a 2nd socket automatically
    sockets[0]!.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(2);

    // Trigger 401 loggedOut -> should stop reconnecting and wipe auth state
    sockets[1]!.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(sockets).toHaveLength(2);
    expect(manager.getStatus("default").status).toBe("logged_out");
    expect(await hasWhatsappQrAuthState(join(baseDir, "default"))).toBe(false);

    await manager.disposeAll();
  });
});
