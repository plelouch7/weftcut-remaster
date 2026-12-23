import { useEffect, useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  SOCIAL_FILE_TYPES, SOCIAL_NETWORKS, SOCIAL_PROGRESS, socialFileType,
  type SocialNetwork, type SocialPostRequest, type SocialPostResult, type SocialProgress, type SocialTarget,
} from "../../shared/social";
import { listen } from "@/bridge/events";
import { open as openExternal } from "@/bridge/shell";
import { Button } from "@/components/ui/button";
import { AppCheckbox } from "../components/AppCheckbox";
import { AppDialog } from "../components/AppDialog";
import { AppInput } from "../components/AppInput";
import { AppSelect } from "../components/AppSelect";
import { refusalText } from "../errors/tryMutate";
import { socialCancel, socialPost, socialTarget } from "../ipc";
import { SocialAccountCard, useSocialStatus } from "./SocialAccountCard";

const MUSIC_URL = "https://www.tiktok.com/legal/page/global/music-usage-confirmation/en";
const BRANDED_URL = "https://www.tiktok.com/legal/page/global/bc-policy/en";

type Fields = Omit<SocialPostRequest, "network" | "jobId">;
/// Nothing is chosen for the user: TikTok's sharing guidelines forbid a
/// default audience or interaction, and a wrong audience cannot be taken back.
const BLANK: Fields = { title: "", text: "" };

/// Posts one finished export. Each network gets its own answer to "who sees
/// it", so switching network clears everything but the words.
export function SocialPostDialog({ jobId, outputPath, durationUs, onClose }: {
  jobId: string; outputPath: string; durationUs: number; onClose: () => void;
}) {
  const { t } = useTranslation();
  const status = useSocialStatus();
  const [network, setNetwork] = useState<SocialNetwork>("youtube");
  const [fields, setFields] = useState<Fields>(BLANK);
  const [disclose, setDisclose] = useState(false);
  const [target, setTarget] = useState<SocialTarget | null>(null);
  const [targetError, setTargetError] = useState("");
  const [progress, setProgress] = useState<SocialProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [result, setResult] = useState<SocialPostResult | null>(null);
  const change = (patch: Partial<Fields>) => setFields(prev => ({ ...prev, ...patch }));
  const name = t(`social.network.${network}`);
  const connected = status?.[network].connected === true;
  const accepted = !!socialFileType(network, outputPath);

  useEffect(() => {
    const listening = listen<SocialProgress>(SOCIAL_PROGRESS, e => setProgress(e.payload));
    return () => { void listening.then(stop => stop()); };
  }, []);

  useEffect(() => {
    if (!connected || !accepted) return;
    let stale = false;
    setTarget(null); setTargetError("");
    socialTarget(network).then(next => {
      if (stale) return;
      setTarget(next);
      if (next.pages?.length === 1) change({ pageId: next.pages[0]!.id });
    }, (e: unknown) => { if (!stale) setTargetError(refusalText(e)); });
    return () => { stale = true; };
  }, [network, connected, accepted]);

  const choose = (next: SocialNetwork) => {
    setNetwork(next); setTarget(null); setTargetError(""); setDisclose(false); setFailure(""); setResult(null); setProgress(null);
    setFields(({ title, text }) => ({ title, text }));
  };
  const post = async () => {
    setBusy(true); setFailure(""); setResult(null); setProgress(null);
    try { setResult(await socialPost({ network, jobId, ...fields })); }
    catch (e) { setFailure(refusalText(e)); }
    finally { setBusy(false); }
  };

  const limit = target?.tiktok?.maxDurationS;
  const tooLong = limit !== undefined && durationUs > limit * 1_000_000;
  const ready = connected && accepted && !!target && !tooLong && (
    network === "youtube" ? !!fields.title.trim() && !!fields.privacy
    : network === "facebook" ? !!fields.pageId
    : network === "tiktok" ? !!fields.privacy && (!disclose || !!fields.yourBrand || !!fields.brandedContent)
      && !(fields.brandedContent && fields.privacy === "SELF_ONLY")
    : true);

  const row = (label: string, control: ReactNode) => (
    <div className="settings-control-row"><span className="settings-toggle-label">{label}</span>{control}</div>
  );
  const check = (label: string, checked: boolean, onChange: (checked: boolean) => void, hint?: string, disabled = false) => (
    <label className="settings-toggle-row">
      <AppCheckbox checked={checked} onCheckedChange={onChange} disabled={disabled} />
      <span>
        <span className="settings-toggle-label">{label}</span>
        {hint && <span className="settings-toggle-hint">{hint}</span>}
      </span>
    </label>
  );
  const words = (label: string, maxLength?: number) => (
    <label className="social-post-field">
      <span className="settings-toggle-label">{label}</span>
      <textarea className="app-input resize-y" rows={4} value={fields.text} maxLength={maxLength} aria-label={label}
        onChange={e => change({ text: e.target.value })} />
    </label>
  );
  const visibility = (options: string[]) => row(t("social.visibility"), (
    <AppSelect className="settings-select" value={fields.privacy ?? ""} placeholder={t("social.choose")} ariaLabel={t("social.visibility")}
      onValueChange={privacy => change({ privacy })}
      options={options.map(value => ({ value, label: t(`social.privacy.${value}` as "social.privacy.public"),
        disabled: value === "SELF_ONLY" && fields.brandedContent === true }))} />
  ));
  const link = (url: string) => <button type="button" className="about-link" onClick={() => void openExternal(url)} />;

  const form = target && <>
    {target.account && <p className="settings-model-state">{t("social.account", { account: target.account })}</p>}
    {target.pages && (target.pages.length === 0
      ? <p className="settings-warn" role="alert">{t("social.no_pages")}</p>
      : row(t("social.page"), <AppSelect className="settings-select" value={fields.pageId ?? ""} placeholder={t("social.choose")}
          ariaLabel={t("social.page")} onValueChange={pageId => change({ pageId })}
          options={target.pages.map(p => ({ value: p.id, label: p.name }))} />))}
    {(network === "youtube" || network === "facebook") && (
      <label className="social-post-field">
        <span className="settings-toggle-label">{t("social.title")}</span>
        <AppInput value={fields.title} onValueChange={title => change({ title })} ariaLabel={t("social.title")}
          {...(network === "youtube" ? { maxLength: 100 } : {})} />
      </label>
    )}
    {network === "tiktok" ? words(t("social.caption"), 2200) : words(t(network === "x" ? "social.post_text" : "social.description"))}
    {network === "youtube" && <>
      {visibility(["private", "unlisted", "public"])}
      {check(t("social.made_for_kids"), fields.madeForKids === true, madeForKids => change({ madeForKids }))}
    </>}
    {target.tiktok && <>
      {visibility(target.tiktok.privacy)}
      {check(t("social.allow_comment"), fields.allowComment === true, allowComment => change({ allowComment }), undefined, !target.tiktok.comment)}
      {check(t("social.allow_duet"), fields.allowDuet === true, allowDuet => change({ allowDuet }), undefined, !target.tiktok.duet)}
      {check(t("social.allow_stitch"), fields.allowStitch === true, allowStitch => change({ allowStitch }), undefined, !target.tiktok.stitch)}
      {check(t("social.disclose"), disclose, next => { setDisclose(next); change({ yourBrand: false, brandedContent: false }); })}
      {disclose && <>
        {check(t("social.your_brand"), fields.yourBrand === true, yourBrand => change({ yourBrand }), t("social.your_brand_hint"))}
        {check(t("social.branded"), fields.brandedContent === true, brandedContent => change({ brandedContent }), t("social.branded_hint"))}
      </>}
      {tooLong && <p className="settings-warn" role="alert">{t("social.too_long", { seconds: limit })}</p>}
      <p className="settings-model-state">
        <Trans i18nKey={fields.brandedContent ? "social.consent_branded" : "social.consent_music"}
          components={{ music: link(MUSIC_URL), branded: link(BRANDED_URL) }} />
      </p>
    </>}
  </>;

  const percent = progress?.phase === "upload" && progress.progress !== undefined ? Math.round(progress.progress * 100) : undefined;
  const phase = t(`social.phase.${progress?.phase ?? "upload"}`);

  return (
    <AppDialog title={t("social.post_title")} onClose={busy ? undefined : onClose} dismissOnPointerOutside={false}
      panelClassName="settings-panel export-progress-panel">
      <div className="export-progress-body">
        {row(t("social.network_label"), (
          <AppSelect className="settings-select" value={network} disabled={busy} ariaLabel={t("social.network_label")}
            onValueChange={next => choose(next as SocialNetwork)}
            options={SOCIAL_NETWORKS.map(n => ({ value: n, label: t(`social.network.${n}`) }))} />
        ))}
        {busy ? (
          <section className="export-work" aria-label={phase}>
            <div className="export-phase-row">
              <p className="export-progress-status" role="status">{phase}</p>
              {percent !== undefined && <span className="export-percent">{percent}%</span>}
            </div>
            {percent !== undefined && <div className="progress-track" role="progressbar" aria-label={phase} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
              <div className="progress-fill" style={{ width: `${percent}%` }} />
            </div>}
          </section>
        ) : result ? (
          <p className="export-progress-status" role="status">{t(result.pending ? "social.done_pending" : "social.done", { network: name })}</p>
        ) : !accepted ? (
          <p className="settings-warn" role="alert">{t("social.file_type", { network: name, types: Object.keys(SOCIAL_FILE_TYPES[network]).join(", ").toUpperCase() })}</p>
        ) : status && !connected ? (
          <SocialAccountCard key={network} network={network} status={status[network]} />
        ) : targetError ? (
          <p className="settings-test-err" role="alert">{targetError}</p>
        ) : form || <p className="settings-model-state" role="status">{t("social.loading")}</p>}
        {!busy && failure && (
          <div className="settings-warn export-failure" role="alert">
            <p className="export-progress-status">{t(progress?.phase === "posting" ? "social.failed_unsure" : "social.failed")}</p>
            <p className="export-progress-detail">{failure}</p>
          </div>
        )}
      </div>
      <div className="export-actions export-progress-footer">
        {busy
          ? progress?.phase !== "posting" && <Button variant="secondary" size="lg" onClick={() => void socialCancel(network)}>{t("social.cancel")}</Button>
          : <Button variant="secondary" size="lg" onClick={onClose}>{t("social.close")}</Button>}
        {result?.url && <Button size="lg" onClick={() => void openExternal(result.url!)}>{t("social.open_post")}</Button>}
        {!busy && !result && connected && accepted && (
          <Button size="lg" disabled={!ready} onClick={() => void post()}>{t(failure ? "social.retry" : "social.submit")}</Button>
        )}
      </div>
    </AppDialog>
  );
}
