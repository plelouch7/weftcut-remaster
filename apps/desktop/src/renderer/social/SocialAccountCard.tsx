import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { SOCIAL_CHANGED, SOCIAL_CONSOLES, SOCIAL_NETWORKS, socialRedirectUri, type SocialNetwork, type SocialStatus } from "../../shared/social";
import { listen } from "@/bridge/events";
import { open as openExternal } from "@/bridge/shell";
import { Button } from "@/components/ui/button";
import { AppInput } from "../components/AppInput";
import { refusalText } from "../errors/tryMutate";
import { socialCancel, socialConnect, socialDisconnect, socialStatus } from "../ipc";

export function useSocialStatus(): SocialStatus | null {
  const [status, setStatus] = useState<SocialStatus | null>(null);
  useEffect(() => {
    let disposed = false;
    const refresh = () => void socialStatus().then(next => { if (!disposed) setStatus(next); }).catch(console.warn);
    const listening = listen(SOCIAL_CHANGED, refresh);
    refresh();
    return () => { disposed = true; void listening.then(stop => stop()); };
  }, []);
  return status;
}

/// One network's account: its developer app keys, the browser sign-in and the
/// way out of both. Settings lists all of them; the post dialog shows the one
/// it still needs.
export function SocialAccountCard({ network, status }: { network: SocialNetwork; status: SocialStatus[SocialNetwork] }) {
  const { t } = useTranslation();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [editing, setEditing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const entering = !status.connected && (!status.configured || editing);
  const name = t(`social.network.${network}`);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await action(); } catch (e) { setError(refusalText(e)); }
    finally { setBusy(false); setConnecting(false); }
  };
  const connect = () => {
    setConnecting(true);
    void run(async () => {
      await socialConnect({ network, ...(entering ? { clientId, clientSecret } : {}) });
      setClientId(""); setClientSecret(""); setEditing(false);
    });
  };
  const complete = !entering || !!clientId.trim() && (network === "x" || !!clientSecret.trim());

  return (
    <section className="settings-model-card" aria-label={name}>
      <div className="settings-model-card-header">
        <strong>{name}</strong>
        <span className={status.connected ? "settings-badge settings-badge-on" : "settings-badge"}>
          {t(status.connected ? "social.connected" : "social.not_connected")}
        </span>
      </div>
      {entering && <>
        <p className="settings-model-state">{t(`social.setup.${network}`)}</p>
        {/* Google lets a desktop client return to any loopback address. */}
        {network !== "youtube" && <>
          <div className="settings-key-input-row">
            <span className="settings-slider-label">{t("social.redirect")}</span>
            <AppInput value={socialRedirectUri(network)} onValueChange={() => {}} readOnly mono ariaLabel={t("social.redirect")}
              onFocus={e => e.currentTarget.select()} />
          </div>
          <p className="settings-model-state">{t("social.redirect_hint")}</p>
        </>}
        <div className="settings-key-input-row">
          <span className="settings-slider-label">{t(`social.client_id.${network}`)}</span>
          <AppInput value={clientId} onValueChange={setClientId} disabled={busy} autoComplete="off" spellCheck={false}
            ariaLabel={t(`social.client_id.${network}`)} />
        </div>
        <div className="settings-key-input-row">
          <span className="settings-slider-label">{t(`social.client_secret.${network}`)}</span>
          <AppInput type="password" value={clientSecret} onValueChange={setClientSecret} disabled={busy} autoComplete="off" spellCheck={false}
            ariaLabel={t(`social.client_secret.${network}`)} />
        </div>
      </>}
      {connecting && <p className="settings-model-state" role="status">{t("social.waiting")}</p>}
      {error && <p className="settings-test-err" role="alert">{error}</p>}
      <div className="settings-model-actions">
        {status.connected
          ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(() => socialDisconnect(network, false))}>{t("social.disconnect")}</Button>
          : connecting
            ? <Button size="sm" variant="outline" onClick={() => void socialCancel(network)}>{t("social.cancel")}</Button>
            : <>
              <Button size="sm" disabled={busy || !complete} onClick={connect}>{t("social.connect")}</Button>
              {entering && <Button size="sm" variant="outline" onClick={() => void run(() => openExternal(SOCIAL_CONSOLES[network]))}>{t("social.open_console")}</Button>}
              {status.configured && <>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(!editing)}>{t(editing ? "social.cancel" : "social.change_keys")}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => socialDisconnect(network, true))}>{t("social.forget")}</Button>
              </>}
            </>}
      </div>
    </section>
  );
}

export function SocialSection() {
  const { t } = useTranslation();
  const status = useSocialStatus();
  return (
    <section className="settings-section settings-model-section">
      <p className="settings-blurb">{t("social.settings_blurb")}</p>
      {status && SOCIAL_NETWORKS.map(n => <SocialAccountCard key={n} network={n} status={status[n]} />)}
    </section>
  );
}
