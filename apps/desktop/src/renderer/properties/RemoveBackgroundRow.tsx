import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { logEmit, type EffectView, type LayerSummary } from "../ipc";
import { logMutationFailure, refusalText } from "../errors/tryMutate";
import { layerDisplayName } from "../lib/layerName";
import { cancelRun, clipSpanUs, removeBackground, runProgress, subscribeRuns } from "../matte/removeBackground";
import { matteStore } from "../render/effects/matteStore";
import { useMediaById } from "../state/projectStore";

/// Two frames at 24 fps: a clip's end rarely falls on its last frame's stamp.
const SLACK_US = 84_000;

type Problem = "missing" | "other_media" | "partial";

/// The `remove_background` card's analysis: start, progress, and what is wrong
/// with the one it has.
export function RemoveBackgroundRow({ layer, effect }: { layer: LayerSummary; effect: EffectView }) {
  const { t } = useTranslation();
  const mediaId = layer.params.kind === "VideoClip" ? layer.params.media_id : null;
  const media = useMediaById(mediaId);
  const progress = useSyncExternalStore(subscribeRuns, () => runProgress(effect.id));
  const problem = useSyncExternalStore(matteStore.subscribe, (): Problem | null => {
    if (!effect.matte || !mediaId) return null;
    if (matteStore.isMissing(effect.matte)) return "missing";
    const matte = matteStore.get(effect.matte);
    if (!matte) return null;
    if (matte.media !== mediaId) return "other_media";
    const { fromUs, toUs } = clipSpanUs(layer);
    const end = Math.min(toUs, media?.duration_us ?? toUs);
    return fromUs < matte.firstUs - SLACK_US || end > matte.lastUs + SLACK_US ? "partial" : null;
  });
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    const clip = layerDisplayName(layer, t);
    const row = { level: "info", category: { kind: "Project" }, source: { kind: "User" }, i18n_args: { clip }, op_id: crypto.randomUUID() } as const;
    setError(null);
    void logEmit({ ...row, message: `Removing the background of ${clip}`, i18n_key: "log.remove_background_started", op_state: { state: "Started" } });
    try {
      const outcome = await removeBackground(layer, effect, media ?? null);
      if (outcome === "not_ready") setError(t("effects.remove_background.not_ready"));
      void logEmit(outcome === "done"
        ? { ...row, message: `Background removed from ${clip}`, i18n_key: "log.remove_background_done", op_state: { state: "Ok" } }
        : { ...row, message: `Background removal of ${clip} stopped`, i18n_key: "log.remove_background_stopped", op_state: { state: "Ok" } });
    } catch (e) {
      setError(refusalText(e));
      logMutationFailure(e, "apply_matte", row.op_id);
    }
  };
  if (!mediaId) return <p className="prop-hint">{t("effects.remove_background.hint")}</p>;
  const busy = progress !== null;
  return (
    <>
      {busy && <p role="status" className="prop-hint">{t("effects.remove_background.busy", { percent: Math.floor(progress * 100) })}</p>}
      {!busy && problem && <p className="settings-error" data-testid="matte-problem">{t(`effects.remove_background.${problem}`)}</p>}
      {!busy && !effect.matte && <p className="prop-hint">{t("effects.remove_background.hint")}</p>}
      {error && <p role="alert" className="settings-error">{error}</p>}
      <div className="prop-effect-add">
        <button type="button" className="effect-add-trigger" data-testid="matte-run" onClick={() => (busy ? cancelRun(effect.id) : void start())}>
          {t(`effects.remove_background.${busy ? "cancel" : effect.matte ? "again" : "analyse"}`)}
        </button>
      </div>
    </>
  );
}
