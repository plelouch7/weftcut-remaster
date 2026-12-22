import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { AppSelect } from "../components/AppSelect";
import { logEmit, stabilizeLayer, type EffectView, type LayerSummary } from "../ipc";
import { logMutationFailure, refusalText } from "../errors/tryMutate";
import { layerDisplayName } from "../lib/layerName";
import { useMediaById } from "../state/projectStore";
import { followSubject, reframeOnSubject, type TrackOutcome } from "../tracking/track";
import { Field } from "./Field";

/** Frames averaged either side of each picture. */
const STRENGTHS = { off: 0, light: 10, medium: 30, strong: 60 } as const;
type Strength = keyof typeof STRENGTHS;

export function StabilizeField({ layer, onMutated }: { layer: LayerSummary; onMutated: () => Promise<void> }) {
  const { t } = useTranslation();
  const media = useMediaById(layer.params.kind === "VideoClip" ? layer.params.media_id : null);
  const [pending, setPending] = useState<Strength | null>(null);
  const [error, setError] = useState<string | null>(null);
  const smoothing = media?.stabilized ?? 0;
  const current = (Object.keys(STRENGTHS) as Strength[]).filter((s) => STRENGTHS[s] <= smoothing).at(-1)!;
  const choose = async (next: Strength) => {
    if (next === current) return;
    const clip = layerDisplayName(layer, t);
    const row = { level: "info", category: { kind: "Project" }, source: { kind: "User" }, i18n_args: { clip }, op_id: crypto.randomUUID() } as const;
    setPending(next);
    setError(null);
    void logEmit({ ...row, message: `Stabilizing ${clip}`, i18n_key: "log.stabilize_started", op_state: { state: "Started" } });
    try {
      await stabilizeLayer(layer.id, STRENGTHS[next]);
      void logEmit({ ...row, message: `Stabilization changed on ${clip}`, i18n_key: "log.stabilize_done", op_state: { state: "Ok" } });
      await onMutated();
    } catch (e) {
      setError(refusalText(e));
      logMutationFailure(e, "stabilize_layer", row.op_id);
    } finally {
      setPending(null);
    }
  };
  return (
    <>
      <Field label={t("stabilize.title")} hint={t("stabilize.hint")}>
        <AppSelect
          value={pending ?? current}
          ariaLabel={t("stabilize.title")}
          disabled={pending !== null}
          onValueChange={(next) => void choose(next as Strength)}
          options={(Object.keys(STRENGTHS) as Strength[]).map((value) => ({ value, label: t(`stabilize.${value}`) }))}
        />
      </Field>
      {pending && <p role="status" className="prop-hint">{t("stabilize.busy")}</p>}
      {error && <p role="alert" className="prop-hint">{error}</p>}
    </>
  );
}

/** Picks a subject in the preview; the clip, or the mask given, then follows it. */
export function TrackSubjectField({ layer, effect, action, tInLayerUs, playheadInSpan, onMutated }: {
  layer: LayerSummary;
  effect?: EffectView;
  action: "follow" | "reframe";
  tInLayerUs: number;
  playheadInSpan: boolean;
  onMutated: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<"idle" | "picking" | "tracking">("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const start = async () => {
    setState("picking");
    setNotice(null);
    try {
      const tUs = layer.t_start_us + tInLayerUs, hint = t("tracking.pick_hint"), picked = () => setState("tracking");
      const outcome: TrackOutcome = action === "reframe"
        ? await reframeOnSubject(layer.id, tUs, hint, picked)
        : await followSubject(layer.id, tUs, hint, picked, effect);
      if (outcome === "lost" || outcome === "no_video") setNotice(t(`tracking.${outcome}`));
      if (outcome === "lost" || outcome === "done") await onMutated();
    } catch (e) {
      setNotice(refusalText(e));
      logMutationFailure(e, "track_motion");
    } finally {
      setState("idle");
    }
  };
  return (
    <>
      <Field as="div" label={t(`tracking.${action}`)} hint={t(effect ? "tracking.mask_hint" : `tracking.${action}_hint`)}>
        <Button size="xs" variant="outline" aria-busy={state === "tracking"} disabled={state !== "idle" || !playheadInSpan}
          data-testid={`track-${effect ? "mask" : action}`} onClick={() => void start()}>
          {t(state === "tracking" ? "tracking.busy" : "tracking.pick")}
        </Button>
      </Field>
      {notice && <p role="alert" className="prop-hint">{notice}</p>}
    </>
  );
}
