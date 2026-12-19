import { DisconnectReason } from "@whiskeysockets/baileys";

export type WhatsappDisconnectAction = "reconnect" | "logged_out" | "replaced";

export interface WhatsappDisconnectDecision {
  action: WhatsappDisconnectAction;
  statusCode: number | null;
  reason: string;
}

export interface ReconnectBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  restartRequiredDelayMs?: number;
  maxAttempts?: number;
}

const DEFAULT_BASE_DELAY_MS = 1_500;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_RESTART_DELAY_MS = 500;
const DEFAULT_MAX_ATTEMPTS = 8;

/** Extracts the HTTP-style status code from a Baileys / Boom disconnect error. */
export function extractDisconnectStatusCode(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as {
    output?: { statusCode?: unknown };
    statusCode?: unknown;
    data?: { statusCode?: unknown };
  };
  for (const val of [
    candidate.output?.statusCode,
    candidate.statusCode,
    candidate.data?.statusCode,
  ]) {
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return null;
}

/**
 * Classifies a Baileys `connection.update` disconnect error into:
 * - `logged_out`: permanent auth invalidation (401/403) requiring a fresh QR scan.
 * - `replaced`: another WhatsApp Web session took over (440); stop reconnecting to avoid fighting.
 * - `reconnect`: transient drop / 515 restartRequired after QR pairing -> reconnect with backoff.
 */
export function classifyWhatsappDisconnect(error: unknown): WhatsappDisconnectDecision {
  const statusCode = extractDisconnectStatusCode(error);
  const message =
    error instanceof Error && error.message
      ? error.message
      : statusCode !== null
        ? `WhatsApp disconnected (status ${statusCode})`
        : "WhatsApp connection closed";

  if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
    return {
      action: "logged_out",
      statusCode,
      reason: "WhatsApp session was logged out. Scan a new QR code to reconnect.",
    };
  }
  if (statusCode === DisconnectReason.connectionReplaced) {
    return {
      action: "replaced",
      statusCode,
      reason: "WhatsApp session was replaced by another connection.",
    };
  }
  if (statusCode === DisconnectReason.restartRequired) {
    return {
      action: "reconnect",
      statusCode,
      reason: "WhatsApp requested a post-pairing restart; reconnecting.",
    };
  }
  return {
    action: "reconnect",
    statusCode,
    reason: message,
  };
}

/**
 * Computes exponential backoff delay in ms for a reconnect attempt, or `null` once `maxAttempts`
 * is exceeded. Uses a fast delay for `515 restartRequired` (standard right after scanning QR).
 */
export function nextReconnectDelayMs(
  attempt: number,
  statusCode: number | null,
  options: ReconnectBackoffOptions = {},
): number | null {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (attempt >= maxAttempts) return null;
  if (statusCode === DisconnectReason.restartRequired && attempt === 0) {
    return options.restartRequiredDelayMs ?? DEFAULT_RESTART_DELAY_MS;
  }
  const base = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const max = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  return Math.min(base * 2 ** Math.max(0, attempt), max);
}
