import type { AuthenticationState, WAMessage } from "@whiskeysockets/baileys";
import makeWASocket, { Browsers, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import {
  loadWhatsappQrAuthState,
  normalizeWhatsappQrAccountId,
  WHATSAPP_QR_DEFAULT_ACCOUNT,
  whatsappQrAuthDir,
  wipeWhatsappQrAuthState,
} from "./auth-store.js";
import type { ReconnectBackoffOptions } from "./reconnect.js";
import { classifyWhatsappDisconnect, nextReconnectDelayMs } from "./reconnect.js";

export type WhatsappQrConnectionStatus =
  | "disconnected"
  | "connecting"
  | "qr_ready"
  | "connected"
  | "logged_out";

export interface WhatsappQrStatusSnapshot {
  accountId: string;
  status: WhatsappQrConnectionStatus;
  qr: string | null;
  qrDataUrl: string | null;
  phoneNumber: string | null;
  jid: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface WhatsappQrInboundMessage {
  accountId: string;
  id: string;
  chatJid: string;
  senderJid: string;
  senderPhone: string | null;
  pushName: string | null;
  text: string;
  isGroup: boolean;
  timestamp: number;
}

/** Minimal Baileys socket contract used by WhatsappQrManager (easy to mock in unit tests). */
export interface BaileysSocketLike {
  ev: {
    on(event: string, listener: (...args: unknown[]) => void): void;
    off?(event: string, listener: (...args: unknown[]) => void): void;
  };
  user?: { id?: string; name?: string } | null;
  sendMessage(
    jid: string,
    content: { text: string },
  ): Promise<{ key?: { id?: string | null } } | undefined>;
  logout?(): Promise<void>;
  end?(error?: Error): void;
}

export type CreateBaileysSocket = (input: {
  auth: AuthenticationState;
  accountId: string;
}) => Promise<BaileysSocketLike>;

export type RenderQrDataUrl = (qr: string) => Promise<string>;

export interface WhatsappQrManagerOptions {
  baseDir?: string;
  createSocket?: CreateBaileysSocket;
  loadAuthState?: (
    authDir: string,
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  renderQrDataUrl?: RenderQrDataUrl;
  reconnect?: ReconnectBackoffOptions;
}

const MAX_REMEMBERED_OUTBOUND_IDS = 500;

/** Extracts the numeric phone portion from a WhatsApp JID (e.g. `50370001111:12@s.whatsapp.net`). */
export function extractPhoneFromJid(jid?: string | null): string | null {
  if (!jid) return null;
  const userPart = jid.split("@")[0]?.split(":")[0] ?? "";
  const digits = userPart.replace(/[^0-9]/g, "");
  return digits.length >= 6 ? digits : null;
}

/** Normalizes a phone number or JID into a WhatsApp JID suitable for `sendMessage`. */
export function normalizeWhatsappJid(to: string): string {
  const trimmed = to.trim();
  if (!trimmed) throw new Error("WhatsApp recipient cannot be empty.");
  if (trimmed.includes("@")) return trimmed;
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (digits.length < 6) {
    throw new Error("Provide a valid WhatsApp phone number with country code or a full JID.");
  }
  return `${digits}@s.whatsapp.net`;
}

/** Extracts displayable text from a Baileys WAMessage payload, or null when non-text/empty. */
export function extractBaileysMessageText(message: WAMessage["message"]): string | null {
  if (!message) return null;
  const text =
    message.conversation ??
    message.extendedTextMessage?.text ??
    message.imageMessage?.caption ??
    message.videoMessage?.caption ??
    message.documentMessage?.caption ??
    null;
  const trimmed = text?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Normalizes a Baileys `messages.upsert` item into a clean inbound event, filtering out status
 * broadcasts, own echoes, and empty protocol messages.
 */
export function normalizeBaileysInboundMessage(
  accountId: string,
  msg: WAMessage,
  recentOutboundIds?: ReadonlySet<string>,
): WhatsappQrInboundMessage | null {
  const chatJid = msg.key?.remoteJid ?? "";
  if (!chatJid || chatJid === "status@broadcast") return null;
  if (msg.key?.fromMe) return null;
  const id = msg.key?.id ?? "";
  if (!id || recentOutboundIds?.has(id)) return null;
  const text = extractBaileysMessageText(msg.message);
  if (!text) return null;

  const isGroup = chatJid.endsWith("@g.us");
  const senderJid = (isGroup ? msg.key?.participant : chatJid) ?? chatJid;
  const rawTs = msg.messageTimestamp;
  const timestamp =
    typeof rawTs === "number"
      ? rawTs * 1_000
      : typeof rawTs === "bigint"
        ? Number(rawTs) * 1_000
        : Date.now();

  return {
    accountId,
    id,
    chatJid,
    senderJid,
    senderPhone: extractPhoneFromJid(senderJid),
    pushName: msg.pushName ?? null,
    text,
    isGroup,
    timestamp,
  };
}

async function defaultCreateSocket(input: {
  auth: AuthenticationState;
  accountId: string;
}): Promise<BaileysSocketLike> {
  const versionInfo = await fetchLatestBaileysVersion().catch(() => undefined);
  const socket = makeWASocket({
    auth: input.auth,
    version: versionInfo?.version,
    browser: Browsers.ubuntu("Rakazo"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });
  return socket as unknown as BaileysSocketLike;
}

async function defaultRenderQrDataUrl(qr: string): Promise<string> {
  return QRCode.toDataURL(qr, { margin: 2, width: 320 });
}

interface ManagedAccount {
  accountId: string;
  authDir: string;
  socket: BaileysSocketLike | null;
  snapshot: WhatsappQrStatusSnapshot;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  manuallyDisconnected: boolean;
  recentOutboundIds: Set<string>;
}

/**
 * Manages isolated personal WhatsApp Web (Baileys) sessions linked via QR code.
 * Completely separate from Rakazo's official WhatsApp Business Cloud provider.
 */
export class WhatsappQrManager {
  private readonly accounts = new Map<string, ManagedAccount>();
  private readonly inboundListeners = new Set<(message: WhatsappQrInboundMessage) => void>();
  private readonly baseDir?: string;
  private readonly createSocket: CreateBaileysSocket;
  private readonly loadAuthState: (
    authDir: string,
  ) => Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }>;
  private readonly renderQrDataUrl: RenderQrDataUrl;
  private readonly reconnectOpts: ReconnectBackoffOptions;

  constructor(options: WhatsappQrManagerOptions = {}) {
    this.baseDir = options.baseDir;
    this.createSocket = options.createSocket ?? defaultCreateSocket;
    this.loadAuthState = options.loadAuthState ?? loadWhatsappQrAuthState;
    this.renderQrDataUrl = options.renderQrDataUrl ?? defaultRenderQrDataUrl;
    this.reconnectOpts = options.reconnect ?? {};
  }

  onInboundMessage(listener: (message: WhatsappQrInboundMessage) => void): () => void {
    this.inboundListeners.add(listener);
    return () => {
      this.inboundListeners.delete(listener);
    };
  }

  getStatus(accountId?: string | null): WhatsappQrStatusSnapshot {
    const id = normalizeWhatsappQrAccountId(accountId);
    const existing = this.accounts.get(id);
    if (existing) return { ...existing.snapshot };
    return {
      accountId: id,
      status: "disconnected",
      qr: null,
      qrDataUrl: null,
      phoneNumber: null,
      jid: null,
      lastError: null,
      updatedAt: new Date().toISOString(),
    };
  }

  async startLogin(accountId?: string | null): Promise<WhatsappQrStatusSnapshot> {
    const id = normalizeWhatsappQrAccountId(accountId);
    const authDir = await whatsappQrAuthDir(id, this.baseDir);

    let managed = this.accounts.get(id);
    if (managed) {
      if (managed.snapshot.status === "connected") {
        return { ...managed.snapshot };
      }
      this.stopSocket(managed);
    } else {
      managed = {
        accountId: id,
        authDir,
        socket: null,
        snapshot: this.getStatus(id),
        reconnectTimer: null,
        reconnectAttempt: 0,
        manuallyDisconnected: false,
        recentOutboundIds: new Set(),
      };
      this.accounts.set(id, managed);
    }

    managed.manuallyDisconnected = false;
    managed.reconnectAttempt = 0;
    await this.openSocket(managed);
    return { ...managed.snapshot };
  }

  async disconnect(
    accountId?: string | null,
    options: { wipeAuth?: boolean } = {},
  ): Promise<WhatsappQrStatusSnapshot> {
    const id = normalizeWhatsappQrAccountId(accountId);
    const managed = this.accounts.get(id);
    const authDir = managed?.authDir ?? (await whatsappQrAuthDir(id, this.baseDir));

    if (managed) {
      managed.manuallyDisconnected = true;
      if (options.wipeAuth && managed.socket?.logout) {
        await managed.socket.logout().catch(() => undefined);
      }
      this.stopSocket(managed);
      this.updateSnapshot(managed, {
        status: options.wipeAuth ? "logged_out" : "disconnected",
        qr: null,
        qrDataUrl: null,
        phoneNumber: null,
        jid: null,
        lastError: null,
      });
    }

    if (options.wipeAuth) {
      await wipeWhatsappQrAuthState(authDir);
    }

    return this.getStatus(id);
  }

  async sendText(
    accountId: string | null | undefined,
    to: string,
    text: string,
  ): Promise<{ ok: true; messageId: string | null }> {
    const id = normalizeWhatsappQrAccountId(accountId);
    const managed = this.accounts.get(id);
    if (!managed?.socket || managed.snapshot.status !== "connected") {
      throw new Error("WhatsApp QR is not connected. Scan the QR code first.");
    }
    const jid = normalizeWhatsappJid(to);
    const res = await managed.socket.sendMessage(jid, { text });
    const messageId = res?.key?.id ?? null;
    if (messageId) {
      managed.recentOutboundIds.add(messageId);
      if (managed.recentOutboundIds.size > MAX_REMEMBERED_OUTBOUND_IDS) {
        const oldest = managed.recentOutboundIds.values().next().value;
        if (oldest) managed.recentOutboundIds.delete(oldest);
      }
    }
    return { ok: true, messageId };
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.accounts.keys()]) {
      await this.disconnect(id, { wipeAuth: false });
    }
    this.accounts.clear();
  }

  private updateSnapshot(
    managed: ManagedAccount,
    patch: Partial<Omit<WhatsappQrStatusSnapshot, "accountId" | "updatedAt">>,
  ): void {
    managed.snapshot = {
      ...managed.snapshot,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
  }

  private stopSocket(managed: ManagedAccount): void {
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
    if (managed.socket) {
      const sock = managed.socket;
      managed.socket = null;
      try {
        sock.end?.();
      } catch {
        // Ignore teardown error.
      }
    }
  }

  private async openSocket(managed: ManagedAccount): Promise<void> {
    this.stopSocket(managed);
    this.updateSnapshot(managed, {
      status: "connecting",
      qr: null,
      qrDataUrl: null,
      lastError: null,
    });

    const { state, saveCreds } = await this.loadAuthState(managed.authDir);
    const socket = await this.createSocket({ auth: state, accountId: managed.accountId });
    managed.socket = socket;

    socket.ev.on("creds.update", () => {
      void saveCreds().catch(() => undefined);
    });

    socket.ev.on("connection.update", (rawUpdate: unknown) => {
      if (managed.socket !== socket) return;
      const update = (rawUpdate ?? {}) as {
        connection?: string;
        qr?: string;
        lastDisconnect?: { error?: unknown };
      };

      if (update.qr) {
        const qrString = update.qr;
        this.updateSnapshot(managed, {
          status: "qr_ready",
          qr: qrString,
          lastError: null,
        });
        void this.renderQrDataUrl(qrString)
          .then((qrDataUrl) => {
            if (managed.socket === socket && managed.snapshot.qr === qrString) {
              this.updateSnapshot(managed, { qrDataUrl });
            }
          })
          .catch(() => undefined);
      }

      if (update.connection === "open") {
        managed.reconnectAttempt = 0;
        const jid = socket.user?.id ?? null;
        this.updateSnapshot(managed, {
          status: "connected",
          qr: null,
          qrDataUrl: null,
          jid,
          phoneNumber: extractPhoneFromJid(jid),
          lastError: null,
        });
        return;
      }

      if (update.connection === "close") {
        if (managed.manuallyDisconnected) return;
        const decision = classifyWhatsappDisconnect(update.lastDisconnect?.error);
        if (decision.action === "logged_out") {
          this.stopSocket(managed);
          this.updateSnapshot(managed, {
            status: "logged_out",
            qr: null,
            qrDataUrl: null,
            phoneNumber: null,
            jid: null,
            lastError: decision.reason,
          });
          void wipeWhatsappQrAuthState(managed.authDir).catch(() => undefined);
          return;
        }
        if (decision.action === "replaced") {
          this.stopSocket(managed);
          this.updateSnapshot(managed, {
            status: "disconnected",
            qr: null,
            qrDataUrl: null,
            lastError: decision.reason,
          });
          return;
        }

        const delayMs = nextReconnectDelayMs(
          managed.reconnectAttempt,
          decision.statusCode,
          this.reconnectOpts,
        );
        if (delayMs === null) {
          this.stopSocket(managed);
          this.updateSnapshot(managed, {
            status: "disconnected",
            qr: null,
            qrDataUrl: null,
            lastError: `${decision.reason} (reconnect limit reached)`,
          });
          return;
        }

        managed.reconnectAttempt += 1;
        this.updateSnapshot(managed, {
          status: "connecting",
          qr: null,
          qrDataUrl: null,
          lastError: decision.reason,
        });
        managed.reconnectTimer = setTimeout(() => {
          managed.reconnectTimer = null;
          if (!managed.manuallyDisconnected) {
            void this.openSocket(managed).catch((err) => {
              this.updateSnapshot(managed, {
                status: "disconnected",
                lastError: err instanceof Error ? err.message : String(err),
              });
            });
          }
        }, delayMs);
        managed.reconnectTimer.unref?.();
      }
    });

    socket.ev.on("messages.upsert", (rawPayload: unknown) => {
      if (managed.socket !== socket) return;
      const payload = (rawPayload ?? {}) as { messages?: WAMessage[]; type?: string };
      if (payload.type && payload.type !== "notify") return;
      for (const msg of payload.messages ?? []) {
        const normalized = normalizeBaileysInboundMessage(
          managed.accountId,
          msg,
          managed.recentOutboundIds,
        );
        if (!normalized) continue;
        for (const listener of this.inboundListeners) {
          try {
            listener(normalized);
          } catch {
            // Keep other listeners running.
          }
        }
      }
    });
  }
}

export const whatsappQrManager = new WhatsappQrManager();
export { WHATSAPP_QR_DEFAULT_ACCOUNT };
