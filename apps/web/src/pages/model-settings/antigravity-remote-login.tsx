import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, FieldLabel, FormActions, Input, OptionSelect } from "@rakazo/ui-web";
import { ExternalLink, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Notice } from "../../components/Notice";
import { rpc } from "../../lib/query/rpc";

type ProfileItem = {
  id: string;
  isDefault: boolean;
  authenticated: boolean;
  status?: "healthy" | "cooldown" | "needs-reauth";
  cooldownUntil?: string | null;
  cooldownReason?: "quota" | "signed-out" | null;
};

type PendingSession = {
  sessionId: string;
  profileId: string;
  authorizationUrl: string;
  expiresAt: string;
};

export function AntigravityRemoteLogin({
  disabled,
  onSignedIn,
}: {
  disabled: boolean;
  onSignedIn: () => void;
}) {
  const { t } = useLingui();
  const [profiles, setProfiles] = useState<ProfileItem[]>([
    { id: "default", isDefault: true, authenticated: false },
  ]);
  const [selectedProfile, setSelectedProfile] = useState("default");
  const [newProfileName, setNewProfileName] = useState("");
  const [addingProfile, setAddingProfile] = useState(false);
  const [pending, setPending] = useState<PendingSession | null>(null);
  const [callbackInput, setCallbackInput] = useState("");
  const [busyAction, setBusyAction] = useState<"start" | "submit" | "profile" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const loadProfiles = useCallback(async () => {
    if (typeof rpc.models.antigravityProfiles !== "function") return;
    try {
      const res = await rpc.models.antigravityProfiles({});
      if (res.profiles.length > 0) {
        setProfiles(res.profiles);
      }
    } catch {
      // Ignore profile list error when host is unavailable; probeCli already shows the reason.
    }
  }, []);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const handleStartLogin = async () => {
    if (typeof rpc.models.startAntigravityLogin !== "function") return;
    setError(null);
    setSuccess(null);
    setBusyAction("start");
    try {
      const started = await rpc.models.startAntigravityLogin({ profileId: selectedProfile });
      setPending(started);
      setCallbackInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not start Google sign-in.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSubmitCallback = async () => {
    if (!pending || typeof rpc.models.submitAntigravityLogin !== "function") return;
    setError(null);
    setBusyAction("submit");
    try {
      const result = await rpc.models.submitAntigravityLogin({
        sessionId: pending.sessionId,
        callbackInput: callbackInput.trim(),
      });
      setPending(null);
      setCallbackInput("");
      setSuccess(
        result.authenticated
          ? t`Google account connected (${result.profileId}).`
          : t`Sign-in finished (${result.profileId}). Checking models…`,
      );
      await loadProfiles();
      onSignedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not complete Google sign-in.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelLogin = async () => {
    if (!pending) return;
    const sessionId = pending.sessionId;
    setPending(null);
    setCallbackInput("");
    if (typeof rpc.models.cancelAntigravityLogin === "function") {
      await rpc.models.cancelAntigravityLogin({ sessionId }).catch(() => undefined);
    }
  };

  const handleCreateProfile = async () => {
    const trimmed = newProfileName.trim().toLowerCase();
    if (!trimmed || typeof rpc.models.createAntigravityProfile !== "function") return;
    setError(null);
    setBusyAction("profile");
    try {
      const created = await rpc.models.createAntigravityProfile({ profileId: trimmed });
      setNewProfileName("");
      setAddingProfile(false);
      await loadProfiles();
      setSelectedProfile(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not create profile.`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteProfile = async (profileId: string) => {
    if (typeof rpc.models.deleteAntigravityProfile !== "function") return;
    setError(null);
    setBusyAction("profile");
    try {
      await rpc.models.deleteAntigravityProfile({ profileId });
      await loadProfiles();
      if (selectedProfile === profileId) setSelectedProfile("default");
    } catch (err) {
      setError(err instanceof Error ? err.message : t`Could not remove profile.`);
    } finally {
      setBusyAction(null);
    }
  };

  const isBusy = disabled || busyAction !== null;
  const activeProfile = profiles.find((p) => p.id === selectedProfile);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-body-sm font-medium text-foreground">
          <Trans>Google AI Pro / Antigravity account</Trans>
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isBusy}
          onClick={() => setAddingProfile((prev) => !prev)}
        >
          <Plus className="mr-1 size-3.5" />
          <Trans>Add account</Trans>
        </Button>
      </div>

      {profiles.length > 1 || activeProfile?.authenticated ? (
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Field>
              <FieldLabel
                htmlFor="antigravity-profile"
                className="font-normal text-muted-foreground"
              >
                <Trans>Account profile</Trans>
              </FieldLabel>
              <OptionSelect
                id="antigravity-profile"
                aria-label={t`Account profile`}
                options={profiles.map((profile) => ({
                  value: profile.id,
                  label: !profile.authenticated
                    ? `${profile.id} (${t`not connected`})`
                    : profile.status === "cooldown"
                      ? `${profile.id} (${t`cooling down`})`
                      : profile.status === "needs-reauth"
                        ? `${profile.id} (${t`re-auth needed`})`
                        : `${profile.id} (${t`connected`})`,
                }))}
                value={selectedProfile}
                onValueChange={(value) => {
                  setSelectedProfile(value);
                  setPending(null);
                  setError(null);
                }}
                disabled={isBusy}
                size="sm"
              />
            </Field>
          </div>
          {activeProfile && !activeProfile.isDefault ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t`Remove profile`}
              disabled={isBusy}
              onClick={() => void handleDeleteProfile(activeProfile.id)}
            >
              <Trash2 className="size-4" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {addingProfile ? (
        <div className="flex items-center gap-2">
          <Input
            value={newProfileName}
            onChange={(e) => setNewProfileName(e.target.value)}
            placeholder={t`e.g. cuenta-2`}
            disabled={isBusy}
            className="flex-1"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isBusy || !newProfileName.trim()}
            onClick={() => void handleCreateProfile()}
          >
            <Trans>Create</Trans>
          </Button>
        </div>
      ) : null}

      {activeProfile?.status === "cooldown" && activeProfile.cooldownUntil ? (
        <Notice tone="warning">
          <Trans>
            This Google account hit a quota limit and is cooling down until{" "}
            {new Date(activeProfile.cooldownUntil).toLocaleTimeString([], {
              hour: "2-digit",
              minute: "2-digit",
            })}
            . Rakazo will automatically use another account or your backup model meanwhile.
          </Trans>
        </Notice>
      ) : activeProfile?.status === "needs-reauth" ? (
        <Notice tone="error">
          <Trans>This Google account session expired. Sign in again to re-enable it.</Trans>
        </Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      {success ? <Notice tone="success">{success}</Notice> : null}

      {!pending ? (
        <FormActions>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isBusy}
            onClick={() => void handleStartLogin()}
          >
            {busyAction === "start" ? (
              <Trans>Starting Google sign-in…</Trans>
            ) : activeProfile?.authenticated ? (
              <Trans>Sign in with Google again</Trans>
            ) : (
              <Trans>Sign in with Google</Trans>
            )}
          </Button>
        </FormActions>
      ) : (
        <div className="space-y-3">
          <p className="text-body-sm text-muted-foreground">
            <Trans>
              1. Open the Google sign-in link below and authorize your Google AI Pro account. 2.
              Copy the final callback URL (or code) and paste it here.
            </Trans>
          </p>
          <a
            href={pending.authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-body-sm font-medium text-primary underline"
          >
            <ExternalLink className="size-3.5" />
            <Trans>Open Google sign-in</Trans>
          </a>
          <Field>
            <FieldLabel
              htmlFor="antigravity-callback"
              className="font-normal text-muted-foreground"
            >
              <Trans>Callback URL or authorization code</Trans>
            </FieldLabel>
            <Input
              id="antigravity-callback"
              value={callbackInput}
              onChange={(e) => setCallbackInput(e.target.value)}
              placeholder="https://antigravity.google/oauth-callback?code=..."
              disabled={isBusy}
            />
          </Field>
          <FormActions>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isBusy}
              onClick={() => void handleCancelLogin()}
            >
              <Trans>Cancel</Trans>
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={isBusy || !callbackInput.trim()}
              onClick={() => void handleSubmitCallback()}
            >
              {busyAction === "submit" ? (
                <Trans>Finishing sign-in…</Trans>
              ) : (
                <Trans>Complete sign-in</Trans>
              )}
            </Button>
          </FormActions>
        </div>
      )}
    </div>
  );
}
