import { useLingui } from "@lingui/react/macro";
import { cliSelfHostSetupAdvice } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Text, TextInput, View } from "react-native";
import { rpc } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { MODEL_CONNECT_TIMEOUT_MS } from "../../lib/models/model-connection-request";
import { native, useThemedStyles } from "../../lib/native/native";
import { accountRpcQuery, queryClient } from "../../lib/query/query";
import { NativeActionButton } from "../native/native-action-button";
import { MenuPicker } from "../ui/menu-picker";
import { createModelsStyles } from "./model-connection-styles";

type AntigravityProfile = {
  id: string;
  isDefault: boolean;
  authenticated: boolean;
  status?: "healthy" | "cooldown" | "needs-reauth";
  cooldownUntil?: string | null;
  cooldownReason?: "quota" | "signed-out" | null;
};
type PendingLogin = { sessionId: string; profileId: string; authorizationUrl: string };

export function CliConnectionSection({
  provider,
  signInCommand,
  modelId,
  hasCredential,
  busy,
  saving,
  onModelsLoaded,
  onSelectModel,
  onConnect,
}: {
  provider: string;
  signInCommand?: string;
  modelId: string;
  hasCredential: boolean;
  busy: boolean;
  saving: boolean;
  onModelsLoaded: (models: string[], defaultModelId?: string) => void;
  onSelectModel: (id: string) => void;
  onConnect: () => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createModelsStyles);
  const isAntigravity = provider === "antigravity-cli";

  const [profiles, setProfiles] = useState<AntigravityProfile[]>([
    { id: "default", isDefault: true, authenticated: false },
  ]);
  const [selectedProfile, setSelectedProfile] = useState("default");
  const [newProfileId, setNewProfileId] = useState("");
  const [pendingLogin, setPendingLogin] = useState<PendingLogin | null>(null);
  const [callbackInput, setCallbackInput] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);

  const probe = useQuery(
    {
      ...accountRpcQuery(
        "models/probeCli",
        { provider, ...(isAntigravity ? { profileId: selectedProfile } : {}) },
        { timeoutMs: MODEL_CONNECT_TIMEOUT_MS },
      ),
      enabled: Boolean(provider),
      staleTime: 0,
      gcTime: 0,
    },
    queryClient,
  );

  useEffect(() => {
    if (!isAntigravity) return;
    let active = true;
    void rpc("models/antigravityProfiles", {})
      .then((res) => {
        if (active && res.profiles.length > 0) setProfiles(res.profiles);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [isAntigravity]);

  const lastAppliedProbeRef = useRef<typeof probe.data>(undefined);
  useEffect(() => {
    if (!probe.data) return;
    const ids = probe.data.models.map((entry) => entry.id);
    if (lastAppliedProbeRef.current !== probe.data || !modelId || !ids.includes(modelId)) {
      lastAppliedProbeRef.current = probe.data;
      onModelsLoaded(ids, probe.data.defaultModelId);
    }
  }, [probe.data, modelId, onModelsLoaded]);

  const startGoogleLogin = async () => {
    setLoginError(null);
    setLoginNotice(null);
    setLoginBusy(true);
    try {
      const started = await rpc("models/startAntigravityLogin", { profileId: selectedProfile });
      setPendingLogin(started);
      setCallbackInput("");
      await Linking.openURL(started.authorizationUrl).catch(() => undefined);
    } catch (err) {
      setLoginError(errorText(err, t`Could not start Google sign-in`));
    } finally {
      setLoginBusy(false);
    }
  };

  const submitGoogleCallback = async () => {
    if (!pendingLogin || !callbackInput.trim()) return;
    setLoginError(null);
    setLoginBusy(true);
    try {
      const done = await rpc("models/submitAntigravityLogin", {
        sessionId: pendingLogin.sessionId,
        callbackInput: callbackInput.trim(),
      });
      setPendingLogin(null);
      setCallbackInput("");
      setLoginNotice(
        done.authenticated
          ? t`Google account connected (${done.profileId}).`
          : t`Sign-in finished (${done.profileId}).`,
      );
      const refreshed = await rpc("models/antigravityProfiles", {}).catch(() => null);
      if (refreshed?.profiles.length) setProfiles(refreshed.profiles);
      await probe.refetch();
    } catch (err) {
      setLoginError(errorText(err, t`Could not complete Google sign-in`));
    } finally {
      setLoginBusy(false);
    }
  };

  const createProfile = async () => {
    const trimmed = newProfileId.trim().toLowerCase();
    if (!trimmed) return;
    setLoginError(null);
    setLoginBusy(true);
    try {
      const created = await rpc("models/createAntigravityProfile", { profileId: trimmed });
      setNewProfileId("");
      const refreshed = await rpc("models/antigravityProfiles", {}).catch(() => null);
      if (refreshed?.profiles.length) setProfiles(refreshed.profiles);
      setSelectedProfile(created.id);
    } catch (err) {
      setLoginError(errorText(err, t`Could not create account profile`));
    } finally {
      setLoginBusy(false);
    }
  };

  const models = probe.isError ? [] : (probe.data?.models ?? []);
  const probing = probe.isFetching;
  const probeError = probe.isError ? errorText(probe.error, t`Could not verify local CLI`) : null;

  return (
    <View style={styles.keySection}>
      {isAntigravity ? (
        <View style={{ marginBottom: 12 }}>
          {profiles.length > 1 ? (
            <MenuPicker
              label={t`Google account profile`}
              choices={profiles.map((p) => ({
                key: p.id,
                label: !p.authenticated
                  ? p.id
                  : p.status === "cooldown"
                    ? `${p.id} (${t`cooling down`})`
                    : p.status === "needs-reauth"
                      ? `${p.id} (${t`re-auth needed`})`
                      : `${p.id} (${t`connected`})`,
              }))}
              value={selectedProfile}
              onChange={(id) => {
                setSelectedProfile(id);
                setPendingLogin(null);
                setLoginError(null);
              }}
              disabled={busy || loginBusy}
              plain
            />
          ) : null}

          {(() => {
            const active = profiles.find((p) => p.id === selectedProfile);
            if (active?.status === "cooldown" && active.cooldownUntil) {
              const until = new Date(active.cooldownUntil).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              });
              return (
                <Text style={styles.secondary}>
                  {t`Cooling down until ${until} (using next account or backup model).`}
                </Text>
              );
            }
            if (active?.status === "needs-reauth") {
              return (
                <Text style={styles.error}>
                  {t`Google session expired. Sign in again to re-enable this profile.`}
                </Text>
              );
            }
            return null;
          })()}
          {loginError ? <Text style={styles.error}>{loginError}</Text> : null}
          {loginNotice ? <Text style={styles.secondary}>{loginNotice}</Text> : null}

          {!pendingLogin ? (
            <>
              <NativeActionButton
                disabled={busy || loginBusy}
                label={loginBusy ? t`Starting Google sign-in…` : t`Connect Google account`}
                onPress={() => void startGoogleLogin()}
                prominence="primary"
                style={{ marginTop: 8 }}
              />
              <TextInput
                value={newProfileId}
                onChangeText={setNewProfileId}
                placeholder={t`Optional 2nd account name (e.g. cuenta-2)`}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy && !loginBusy}
                style={{
                  marginTop: 8,
                  borderWidth: 1,
                  borderColor: native.separator,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  color: native.label,
                }}
              />
              {newProfileId.trim() ? (
                <NativeActionButton
                  disabled={busy || loginBusy}
                  label={t`Add account profile`}
                  onPress={() => void createProfile()}
                  prominence="secondary"
                  style={{ marginTop: 6 }}
                />
              ) : null}
            </>
          ) : (
            <>
              <Text style={styles.secondary}>
                {t`Sign in with Google in your browser, then copy the final callback URL (or code) and paste it below.`}
              </Text>
              <NativeActionButton
                disabled={busy || loginBusy}
                label={t`Open Google sign-in link`}
                onPress={() => void Linking.openURL(pendingLogin.authorizationUrl)}
                prominence="secondary"
                style={{ marginTop: 8 }}
              />
              <TextInput
                value={callbackInput}
                onChangeText={setCallbackInput}
                placeholder="https://antigravity.google/oauth-callback?code=..."
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy && !loginBusy}
                style={{
                  marginTop: 8,
                  borderWidth: 1,
                  borderColor: native.separator,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  color: native.label,
                }}
              />
              <NativeActionButton
                disabled={busy || loginBusy || !callbackInput.trim()}
                label={loginBusy ? t`Finishing sign-in…` : t`Complete sign-in`}
                onPress={() => void submitGoogleCallback()}
                prominence="primary"
                style={{ marginTop: 8 }}
              />
              <NativeActionButton
                disabled={busy || loginBusy}
                label={t`Cancel`}
                onPress={() => {
                  const sid = pendingLogin.sessionId;
                  setPendingLogin(null);
                  setCallbackInput("");
                  void rpc("models/cancelAntigravityLogin", { sessionId: sid }).catch(
                    () => undefined,
                  );
                }}
                prominence="secondary"
                style={{ marginTop: 6 }}
              />
            </>
          )}
        </View>
      ) : null}

      {probeError ? <Text style={styles.error}>{probeError}</Text> : null}
      {probeError && signInCommand ? (
        <>
          <Text style={styles.secondary}>{cliSelfHostSetupAdvice()}</Text>
          <Text selectable style={styles.secondary}>
            {signInCommand}
          </Text>
        </>
      ) : null}
      {probing && models.length === 0 ? <ActivityIndicator color={native.secondaryLabel} /> : null}
      {models.length > 0 ? (
        <>
          {!hasCredential ? (
            <MenuPicker
              label={t`Model`}
              choices={models.map((entry) => ({ key: entry.id, label: entry.label }))}
              value={modelId}
              onChange={onSelectModel}
              disabled={busy || probing}
              plain
            />
          ) : null}
          <NativeActionButton
            disabled={busy || probing || !modelId}
            label={saving ? t`Saving…` : hasCredential ? t`Save` : t`Connect`}
            onPress={onConnect}
            prominence={hasCredential ? "secondary" : "primary"}
            style={{ marginTop: 12 }}
          />
          <NativeActionButton
            disabled={busy || probing}
            label={probing ? t`Checking…` : t`Refresh models`}
            onPress={() => void probe.refetch()}
            prominence="secondary"
            style={{ marginTop: 8 }}
          />
        </>
      ) : !probing ? (
        <NativeActionButton
          disabled={busy}
          label={t`Verify`}
          onPress={() => void probe.refetch()}
          prominence="secondary"
          style={{ marginTop: 12 }}
        />
      ) : null}
    </View>
  );
}
