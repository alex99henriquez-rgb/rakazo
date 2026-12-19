export type AntigravityCooldownReason = "quota" | "signed-out";
export type AntigravityProfileStatus = "healthy" | "cooldown" | "needs-reauth";

export interface AntigravityCooldownState {
  status: AntigravityProfileStatus;
  cooldownUntil: string | null;
  cooldownReason: AntigravityCooldownReason | null;
  consecutiveFailures: number;
}

export interface AntigravityCooldownOptions {
  /** Exponential backoff durations in ms for consecutive quota hits (default: 5m -> 15m -> 60m). */
  quotaBackoffMs?: readonly number[];
  /** Cooldown duration in ms when a profile is signed out / token expired (default: 24h). */
  signedOutCooldownMs?: number;
  /** Clock function (injectable for deterministic unit tests). */
  now?: () => number;
}

interface ProfileCooldownRecord {
  reason: AntigravityCooldownReason;
  untilMs: number;
  consecutiveFailures: number;
}

const DEFAULT_QUOTA_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const DEFAULT_SIGNED_OUT_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * Tracks per-profile cooldowns for Antigravity Google accounts (inspired by OpenClaw's
 * auth-profiles cooldown rotation). Exhausted or signed-out profiles are skipped immediately on
 * subsequent turns until their cooldown expires or the user re-authenticates.
 */
export class AntigravityCooldownManager {
  private readonly records = new Map<string, ProfileCooldownRecord>();
  private readonly quotaBackoffMs: readonly number[];
  private readonly signedOutCooldownMs: number;
  private readonly now: () => number;

  constructor(options: AntigravityCooldownOptions = {}) {
    this.quotaBackoffMs =
      options.quotaBackoffMs && options.quotaBackoffMs.length > 0
        ? options.quotaBackoffMs
        : DEFAULT_QUOTA_BACKOFF_MS;
    this.signedOutCooldownMs = options.signedOutCooldownMs ?? DEFAULT_SIGNED_OUT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  recordFailure(profileId: string, reason: AntigravityCooldownReason): AntigravityCooldownState {
    const existing = this.records.get(profileId);
    const consecutiveFailures =
      existing && existing.reason === reason ? existing.consecutiveFailures + 1 : 1;
    const durationMs =
      reason === "signed-out"
        ? this.signedOutCooldownMs
        : this.quotaBackoffMs[Math.min(consecutiveFailures - 1, this.quotaBackoffMs.length - 1)]!;
    const untilMs = this.now() + durationMs;
    this.records.set(profileId, { reason, untilMs, consecutiveFailures });
    return this.getStatus(profileId);
  }

  recordSuccess(profileId: string): void {
    this.records.delete(profileId);
  }

  clearProfile(profileId: string): void {
    this.records.delete(profileId);
  }

  clearAll(): void {
    this.records.clear();
  }

  getStatus(profileId: string): AntigravityCooldownState {
    const rec = this.records.get(profileId);
    if (!rec) {
      return {
        status: "healthy",
        cooldownUntil: null,
        cooldownReason: null,
        consecutiveFailures: 0,
      };
    }
    if (this.now() >= rec.untilMs) {
      // Cooldown expired — recover automatically (keep consecutiveFailures reset on next success).
      return {
        status: "healthy",
        cooldownUntil: null,
        cooldownReason: null,
        consecutiveFailures: rec.consecutiveFailures,
      };
    }
    return {
      status: rec.reason === "signed-out" ? "needs-reauth" : "cooldown",
      cooldownUntil: new Date(rec.untilMs).toISOString(),
      cooldownReason: rec.reason,
      consecutiveFailures: rec.consecutiveFailures,
    };
  }

  isAvailable(profileId: string): boolean {
    return this.getStatus(profileId).status === "healthy";
  }

  selectNextProfile<T extends { id: string; authenticated: boolean }>(
    profiles: readonly T[],
    excludeIds: ReadonlySet<string> = new Set(),
  ): T | undefined {
    return profiles.find(
      (profile) =>
        profile.authenticated && !excludeIds.has(profile.id) && this.isAvailable(profile.id),
    );
  }
}

export const antigravityCooldownManager = new AntigravityCooldownManager();
