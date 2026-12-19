import { Trans, useLingui } from "@lingui/react/macro";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useCallback, useEffect, useState } from "react";
import { Notice } from "../../../components/Notice";
import { QrCode } from "../../../components/QrCode";
import { SettingsCard } from "../../../components/settings/SettingsRows";
import { useSpaceRpc } from "../../../lib/query/space-rpc";

type WhatsappQrStatus = {
  accountId: string;
  status: "disconnected" | "connecting" | "qr_ready" | "connected" | "logged_out";
  qr: string | null;
  qrDataUrl: string | null;
  phoneNumber: string | null;
  jid: string | null;
  lastError: string | null;
  updatedAt: string;
};

const POLL_INTERVAL_MS = 2_500;

export function WhatsappQrSection() {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const [status, setStatus] = useState<WhatsappQrStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasEndpoint =
    typeof rpc.messaging?.whatsappQr?.status === "function" &&
    typeof rpc.messaging?.whatsappQr?.startLogin === "function" &&
    typeof rpc.messaging?.whatsappQr?.disconnect === "function";

  const fetchStatus = useCallback(async () => {
    if (!hasEndpoint) return;
    try {
      const next = await rpc.messaging.whatsappQr.status({});
      setStatus(next);
      setError(null);
    } catch {
      // Non-admin or unavailable — hide silently.
    }
  }, [hasEndpoint, rpc]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  useEffect(() => {
    if (!hasEndpoint) return;
    if (status?.status !== "connecting" && status?.status !== "qr_ready") return;
    const timer = setInterval(() => {
      void fetchStatus();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [fetchStatus, hasEndpoint, status?.status]);

  if (!hasEndpoint || status === null) return null;

  const handleStart = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await rpc.messaging.whatsappQr.startLogin({});
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not start WhatsApp QR login.`);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (wipeAuth: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await rpc.messaging.whatsappQr.disconnect({ wipeAuth });
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not disconnect WhatsApp QR.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3">
      <SectionHeading>
        <Trans>Personal WhatsApp (QR)</Trans>
      </SectionHeading>
      <SettingsCard className="space-y-3 p-4">
        <p className="text-body-sm text-muted-foreground">
          <Trans>
            Link your personal WhatsApp account by scanning a QR code (independent from official
            WhatsApp Business Cloud).
          </Trans>
        </p>

        {error ? <Notice tone="error">{error}</Notice> : null}
        {status.lastError ? <Notice tone="warning">{status.lastError}</Notice> : null}

        {status.status === "connected" ? (
          <div className="space-y-3">
            <Notice tone="success">
              <Trans>
                Connected{status.phoneNumber ? ` (+${status.phoneNumber})` : ""}. Ready to receive
                and send personal WhatsApp messages.
              </Trans>
            </Notice>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void handleDisconnect(false)}
              >
                <Trans>Disconnect</Trans>
              </Button>
              <Button
                type="button"
                variant="destructive-secondary"
                size="sm"
                disabled={busy}
                onClick={() => void handleDisconnect(true)}
              >
                <Trans>Log out &amp; clear session</Trans>
              </Button>
            </div>
          </div>
        ) : status.status === "qr_ready" && status.qr ? (
          <div className="space-y-3">
            <p className="text-body-sm text-foreground">
              <Trans>
                Open WhatsApp on your phone → Linked Devices → Link a Device, and scan this QR code:
              </Trans>
            </p>
            <QrCode value={status.qr} label={t`WhatsApp QR code`} />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void fetchStatus()}
              >
                <Trans>Refresh QR</Trans>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void handleDisconnect(false)}
              >
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy || status.status === "connecting"}
              onClick={() => void handleStart()}
            >
              {status.status === "connecting" ? (
                <Trans>Generating QR code…</Trans>
              ) : (
                <Trans>Connect WhatsApp by QR</Trans>
              )}
            </Button>
          </div>
        )}
      </SettingsCard>
    </section>
  );
}
