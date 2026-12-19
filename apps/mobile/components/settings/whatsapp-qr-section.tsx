import { useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { rpc } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup } from "./settings-group";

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
  const styles = useThemedStyles(createStyles);
  const [status, setStatus] = useState<WhatsappQrStatus>({
    accountId: "default",
    status: "disconnected",
    qr: null,
    qrDataUrl: null,
    phoneNumber: null,
    jid: null,
    lastError: null,
    updatedAt: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await rpc("messaging/whatsappQr/status", {});
      setStatus(next);
      setError(null);
    } catch {
      // Hidden when user lacks messaging admin access or endpoint unavailable.
    }
  }, []);

  useEffect(() => {
    if (status?.status !== "connecting" && status?.status !== "qr_ready") return;
    const timer = setInterval(() => {
      void loadStatus();
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [loadStatus, status?.status]);

  const startLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await rpc("messaging/whatsappQr/startLogin", {});
      setStatus(next);
    } catch (err) {
      setError(errorText(err, t`Could not start WhatsApp QR login`));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async (wipeAuth: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await rpc("messaging/whatsappQr/disconnect", { wipeAuth });
      setStatus(next);
    } catch (err) {
      setError(errorText(err, t`Could not disconnect WhatsApp QR`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroup label={t`Personal WhatsApp (QR)`}>
      <View style={styles.body}>
        <Text style={styles.description}>
          {t`Link your personal WhatsApp account via QR code without using WhatsApp Business Cloud.`}
        </Text>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {status.lastError ? <Text style={styles.description}>{status.lastError}</Text> : null}

        {status.status === "connected" ? (
          <>
            <Text style={styles.connected}>
              {status.phoneNumber
                ? t`Connected (+${status.phoneNumber})`
                : t`WhatsApp QR connected`}
            </Text>
            <NativeActionButton
              disabled={busy}
              label={t`Disconnect`}
              onPress={() => void disconnect(false)}
              prominence="secondary"
              style={{ marginTop: 10 }}
            />
            <NativeActionButton
              disabled={busy}
              label={t`Log out & clear session`}
              onPress={() => void disconnect(true)}
              prominence="secondary"
              style={{ marginTop: 8 }}
            />
          </>
        ) : status.status === "qr_ready" && status.qrDataUrl ? (
          <>
            <Text style={styles.description}>
              {t`Scan this QR code from WhatsApp → Linked Devices:`}
            </Text>
            <View style={styles.qrWrap}>
              <Image source={{ uri: status.qrDataUrl }} style={styles.qrImage} />
            </View>
            <NativeActionButton
              disabled={busy}
              label={t`Cancel`}
              onPress={() => void disconnect(false)}
              prominence="secondary"
              style={{ marginTop: 8 }}
            />
          </>
        ) : (
          <NativeActionButton
            disabled={busy || status.status === "connecting"}
            label={
              status.status === "connecting" ? t`Generating QR code…` : t`Connect WhatsApp by QR`
            }
            onPress={() => void startLogin()}
            prominence="primary"
            style={{ marginTop: 10 }}
          />
        )}
      </View>
    </SettingsGroup>
  );
}

const createStyles = () =>
  StyleSheet.create({
    body: {
      padding: 14,
    },
    description: {
      color: native.secondaryLabel,
      fontSize: 13,
      lineHeight: 18,
    },
    connected: {
      color: native.label,
      fontSize: 14,
      fontWeight: "600",
      marginTop: 8,
    },
    error: {
      color: native.label,
      fontSize: 13,
      marginTop: 6,
    },
    qrWrap: {
      alignItems: "center",
      backgroundColor: native.groupedCell,
      borderRadius: 12,
      marginTop: 10,
      padding: 12,
    },
    qrImage: {
      height: 220,
      width: 220,
    },
  });
