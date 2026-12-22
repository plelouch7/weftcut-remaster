// The envelope drawn on a clip: fade ramps with a handle in each top corner,
// and an Audio clip's gain line with its keys. Drawn on every clip that has
// room, grabbed only on a selected one, so a press meant to select or move a
// clip never edits it. One commit per gesture, on release; Escape drops it.
// Arithmetic: `envelopeGeometry.ts`. See docs/features.md § On-clip envelope.
//
// `aria-hidden`: the inspector's fade and gain fields are the labelled controls
// for the same values.
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { tryMutate } from "../errors/tryMutate";
import { formatTimecode, snapFrameRound } from "../frames";
import { useRetainedPointerGesture } from "../hooks/useItemRetention";
import {
  updateLayerParams,
  updateLayerParamTracks,
  type AnimTrack,
  type LayerParamsPatch,
  type LayerSummary,
} from "../ipc";
import { samplesToPolyline, valueToY, visibleCurve, type CurveGeom } from "../keyframe/curveGraph";
import { useNumberTrackPreview } from "../keyframe/easingPreviewStore";
import { modKeyHeld, modKeyLabel } from "../platform";
import { resolveAnimated } from "../render/animated";
import { uiPixels } from "../settings/layoutTheme";
import { UI_METRICS } from "../settings/uiMetrics";
import {
  draggedFadeUs,
  GAIN_AXIS,
  gainTravelDb,
  movedGainKey,
  raisedGain,
  withGainKey,
  type FadeEdge,
} from "./envelopeGeometry";
import { useSelectKeyframe } from "./keyframeBatch";

type FadeParams = Extract<LayerSummary["params"], { kind: "VideoClip" | "ImageOverlay" | "Audio" }>;
type GainTrack = AnimTrack<number>;

/// Travel below which a press is a click. One pixel of the gain line is more
/// than a dB on a default row, so a wobble must not count.
const DRAG_THRESHOLD_PX = 3;
const FADE_KEY = { in: "fade_in_us", out: "fade_out_us" } as const;

interface Preview {
  fade?: { edge: FadeEdge; us: number };
  gain?: GainTrack;
  readout: { xPx: number; text: string };
}

export function fadeParamsOf(layer: LayerSummary): FadeParams | null {
  const p = layer.params;
  return p.kind === "VideoClip" || p.kind === "ImageOverlay" || p.kind === "Audio" ? p : null;
}

const formatDb = (db: number) => `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;

export function ClipEnvelope({
  layerId, v, widthPx, heightPx, durationUs, pxPerSec, interactive, fpsNum, fpsDen,
}: {
  layerId: string;
  v: FadeParams;
  widthPx: number;
  heightPx: number;
  /// The live length, so the ramps stay on the clip's edges through a trim.
  durationUs: number;
  pxPerSec: number;
  interactive: boolean;
  fpsNum: number;
  fpsDen: number;
}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const beginGesture = useRetainedPointerGesture();
  const selectKey = useSelectKeyframe();
  const [preview, setPreview] = useState<Preview | null>(null);

  // A released gesture keeps its picture until the committed value changes
  // under it, or the clip would flash back to the old one for the round trip.
  const committedGain = v.kind === "Audio" ? v.gain_db : null;
  useEffect(() => setPreview(null), [v.fade_in_us, v.fade_out_us, committedGain]);

  // A keyframe retime or easing armed on another surface draws here too.
  const sharedGain = useNumberTrackPreview(layerId, "gain_db");
  const gain = committedGain === null ? null : (preview?.gain ?? sharedGain ?? committedGain);

  const commit = (write: () => Promise<void>, context: string) => {
    void tryMutate(write, context).then((ok) => {
      if (!ok) setPreview(null);
    });
  };

  /// `draw` answers what the travel makes of the clip; `save` writes the last
  /// answer. A press that never became a drag draws and writes nothing.
  const drag = (
    e: React.PointerEvent,
    draw: (event: PointerEvent, dxPx: number, dyPx: number) => void,
    save: () => void,
  ) => {
    const { clientX, clientY } = e;
    let dragged = false;
    const move = (event: PointerEvent) => {
      const dx = event.clientX - clientX;
      const dy = event.clientY - clientY;
      dragged ||= Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX;
      if (dragged) draw(event, dx, dy);
    };
    beginGesture(layerId, e.pointerId, {
      move,
      release: (event) => {
        move(event);
        save();
      },
      cancel: () => setPreview(null),
    });
  };

  const claim = (e: React.PointerEvent): boolean => {
    if (e.button !== 0) return false;
    // The clip under it would select and arm a move.
    e.stopPropagation();
    e.preventDefault();
    return true;
  };

  const dragFade = (edge: FadeEdge) => (e: React.PointerEvent) => {
    if (!claim(e)) return;
    const fromUs = v[FADE_KEY[edge]];
    let us = fromUs;
    drag(
      e,
      (_, dxPx) => {
        us = draggedFadeUs({
          edge, fromUs, dxPx, pxPerSec, durationUs, fpsNum, fpsDen,
          otherUs: v[FADE_KEY[edge === "in" ? "out" : "in"]],
        });
        const reach = (us / 1_000_000) * pxPerSec;
        setPreview({
          fade: { edge, us },
          readout: { xPx: edge === "in" ? reach : widthPx - reach, text: formatTimecode(us, fpsNum, fpsDen) },
        });
      },
      () => {
        if (us === fromUs) return setPreview(null);
        const patch: LayerParamsPatch = { kind: v.kind, [FADE_KEY[edge]]: us };
        commit(() => updateLayerParams(layerId, patch), "Edit clip fade");
      },
    );
  };

  /// A vertical drag on `from`. Travel adds up move by move, so picking up or
  /// dropping Shift changes the rate from there on and never jumps.
  const dragGain = (
    e: React.PointerEvent,
    from: GainTrack,
    next: (db: number, dxPx: number, fine: boolean) => GainTrack,
    valueOf: (track: GainTrack) => number,
    added = false,
  ) => {
    let track = from;
    let db = 0;
    let lastDy = 0;
    const left = rootRef.current?.getBoundingClientRect().left ?? 0;
    drag(
      e,
      (event, dxPx, dyPx) => {
        db += gainTravelDb(dyPx - lastDy, heightPx, event.shiftKey);
        lastDy = dyPx;
        track = next(db, dxPx, event.shiftKey);
        setPreview({ gain: track, readout: { xPx: event.clientX - left, text: formatDb(valueOf(track)) } });
      },
      () => {
        if (!added && JSON.stringify(track) === JSON.stringify(from)) return setPreview(null);
        commit(() => updateLayerParamTracks(layerId, [["gain_db", track]]), "Edit clip volume");
      },
    );
  };

  const dragKey = (e: React.PointerEvent, from: Extract<GainTrack, { mode: "Keyframed" }>, id: string, added = false) => {
    dragGain(
      e, from,
      (db, dxPx, fine) => movedGainKey({ track: from, id, dxPx, pxPerSec, db, fine, durationUs, fpsNum, fpsDen }),
      (track) => (track.mode === "Keyframed" ? track.value.find((k) => k.id === id)?.value ?? 0 : track.value),
      added,
    );
  };

  const onLineDown = (e: React.PointerEvent) => {
    if (gain === null || !claim(e)) return;
    const xPx = e.clientX - (rootRef.current?.getBoundingClientRect().left ?? 0);
    const tUs = Math.min(
      Math.max(0, snapFrameRound((xPx / pxPerSec) * 1_000_000, fpsNum, fpsDen)),
      durationUs,
    );
    const valueAt = (track: GainTrack) => resolveAnimated(track, tUs, 0);
    if (!modKeyHeld(e)) {
      dragGain(e, gain, (db, _, fine) => raisedGain(gain, db, fine), valueAt);
      return;
    }
    const added = withGainKey(gain, tUs, valueAt(gain));
    if (added === null) return;
    setPreview({ gain: added.track, readout: { xPx, text: formatDb(valueAt(gain)) } });
    dragKey(e, added.track, added.id, true);
  };

  const geom: CurveGeom = { pxPerSec, layerTStartUs: 0, height: heightPx, ...GAIN_AXIS };
  const yOf = (db: number) => valueToY(Math.min(GAIN_AXIS.vmax, Math.max(GAIN_AXIS.vmin, db)), geom);
  const curve = gain?.mode === "Keyframed" ? visibleCurve(gain, durationUs) : null;
  const line = curve === null || gain?.mode !== "Keyframed" ? "" : (() => {
    // Straight out to the clip's edges where a Hold side draws no tail.
    const samples = [
      { tUs: 0, v: resolveAnimated(gain, 0, 0) },
      ...curve.tails.before,
      ...curve.segments.flatMap((s) => s.samples),
      ...curve.tails.after,
      { tUs: durationUs, v: resolveAnimated(gain, durationUs, 0) },
    ];
    return samplesToPolyline(samples, geom).map((p) => `${p.x},${Math.min(heightPx, Math.max(0, p.y))}`).join(" ");
  })();
  const lineHint = t("timeline.gain_line_hint", { mod: modKeyLabel() });
  const handlePx = uiPixels(UI_METRICS.timeline.fadeHandle);
  const linePx = uiPixels(UI_METRICS.timeline.gainLineGrab);
  const grab = interactive ? "pointer-events-auto" : "";

  return (
    <div ref={rootRef} aria-hidden="true" data-testid="clip-envelope" className="pointer-events-none absolute inset-0 z-[2]">
      {(["in", "out"] as const).map((edge) => {
        const us = Math.min(preview?.fade?.edge === edge ? preview.fade.us : v[FADE_KEY[edge]], durationUs);
        const reach = (us / 1_000_000) * pxPerSec;
        const side = edge === "in" ? "left" : "right";
        return (
          <div key={edge}>
            {us > 0 && (
              <svg
                data-testid={`clip-fade-${edge}`}
                className="absolute inset-y-0 h-full"
                style={{ [side]: 0, width: reach }}
                viewBox="0 0 1 1"
                preserveAspectRatio="none"
              >
                <path d={edge === "in" ? "M0 0H1L0 1Z" : "M0 0H1V1Z"} fill="rgb(0 0 0 / 0.5)" />
                <path
                  d={edge === "in" ? "M0 1L1 0" : "M0 0L1 1"}
                  stroke="rgb(255 255 255 / 0.75)" strokeWidth={1} vectorEffect="non-scaling-stroke"
                />
              </svg>
            )}
            {interactive && (
              <span
                data-testid={`clip-fade-handle-${edge}`}
                title={t(`timeline.fade_${edge}_handle`)}
                className="pointer-events-auto absolute top-0 z-[2] cursor-ew-resize rounded-[2px] border border-black/60 bg-white/90 hover:bg-white"
                style={{
                  [side]: Math.min(Math.max(0, reach - handlePx / 2), Math.max(0, widthPx - handlePx)),
                  width: handlePx, height: handlePx,
                }}
                onPointerDown={dragFade(edge)}
                onDoubleClick={(e) => e.stopPropagation()}
              />
            )}
          </div>
        );
      })}
      {gain?.mode === "Static" && (
        <div
          data-testid="clip-gain-line"
          title={lineHint}
          className={`absolute inset-x-0 flex -translate-y-1/2 cursor-ns-resize items-center ${grab}`}
          style={{ top: yOf(gain.value), height: linePx }}
          onPointerDown={onLineDown}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className={`h-px w-full bg-amber-300 ${interactive ? "" : "opacity-50"}`} />
        </div>
      )}
      {curve && (
        <>
          <svg className="absolute inset-0 h-full w-full overflow-visible">
            <polyline points={line} fill="none" className="stroke-amber-300" strokeWidth={1} opacity={interactive ? 1 : 0.5} />
            <polyline
              data-testid="clip-gain-line" points={line} fill="none" stroke="transparent" strokeWidth={linePx}
              className={`cursor-ns-resize ${grab}`} style={interactive ? { pointerEvents: "stroke" } : undefined}
              onPointerDown={onLineDown} onDoubleClick={(e) => e.stopPropagation()}
            ><title>{lineHint}</title></polyline>
          </svg>
          {interactive && curve.keys.map((k) => (
            <span
              key={k.id}
              data-testid="clip-gain-key"
              data-kf-id={k.id}
              title={formatDb(k.value)}
              className="pointer-events-auto absolute size-[calc(8*var(--ui-px))] -translate-x-1/2 -translate-y-1/2 cursor-move rounded-full border border-black/70 bg-amber-300 hover:bg-amber-200"
              style={{ left: (k.t_us / 1_000_000) * pxPerSec, top: yOf(k.value) }}
              onDoubleClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => {
                if (gain?.mode !== "Keyframed" || !claim(e)) return;
                // Selected like any other key, so Delete takes it.
                selectKey({ layerId, paramKey: "gain_db", kfId: k.id });
                dragKey(e, gain, k.id);
              }}
            />
          ))}
        </>
      )}
      {preview && (
        <span
          data-testid="clip-envelope-readout"
          className="absolute top-1/2 z-[3] -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded bg-black/80 px-1 py-0.5 text-[length:var(--font-size-micro)] font-semibold leading-none text-white"
          style={{ left: preview.readout.xPx }}
        >
          {preview.readout.text}
        </span>
      )}
    </div>
  );
}
