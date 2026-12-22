// Runs the background analysis of a clip (ADR 0206). It outlives the panel that
// started it, so its state lives here, by effect.
import { convertFileSrc } from "@/bridge/ipc";
import { applyMatte, type EffectView, type LayerSummary, type MediaSummary } from "../ipc";
import { sourceIn, sourceOut } from "../layerTiming";
import { resolveDecode } from "../render/decodeRoute";
import { acquireRenderResources } from "../render/resourceClient";
import { approximateTime } from "../timeMapping";
import type { MatteReply, MatteRequest } from "./matte.worker";

/// Analysed past each end of the clip, so a small trim outwards or a transition
/// needs no second run.
const HANDLE_US = 1_000_000;

interface Run { progress: number; cancel(): void }
const runs = new Map<string, Run>();
const listeners = new Set<() => void>();
const changed = () => { for (const fn of listeners) fn(); };

export function subscribeRuns(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
/// 0..1, or null when no analysis of this effect is running.
export const runProgress = (effectId: string): number | null => runs.get(effectId)?.progress ?? null;
export const cancelRun = (effectId: string): void => runs.get(effectId)?.cancel();

/// The source span a clip shows.
export function clipSpanUs(layer: LayerSummary): { fromUs: number; toUs: number } {
  return {
    fromUs: approximateTime(sourceIn(layer.params as Parameters<typeof sourceIn>[0])),
    toUs: approximateTime(sourceOut(layer as Parameters<typeof sourceOut>[0])),
  };
}

function compute(request: MatteRequest, effectId: string): Promise<Uint8Array | null> {
  const worker = new Worker(new URL("./matte.worker.ts", import.meta.url), { type: "module" });
  return new Promise<Uint8Array | null>((resolve, reject) => {
    runs.set(effectId, { progress: 0, cancel: () => resolve(null) });
    changed();
    worker.onerror = (e) => reject(new Error(e.message || "the analysis worker failed"));
    worker.onmessage = ({ data }: MessageEvent<MatteReply>) => {
      if ("matte" in data) resolve(data.matte);
      else if ("error" in data) reject(new Error(data.error));
      else {
        const run = runs.get(effectId);
        if (run && Math.floor(run.progress * 100) !== Math.floor(data.progress * 100)) {
          runs.set(effectId, { ...run, progress: data.progress });
          changed();
        }
      }
    };
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}

export type RemoveOutcome = "done" | "cancelled" | "not_ready";

/// Finds the people in the clip and hands `effect` the result.
export async function removeBackground(layer: LayerSummary, effect: EffectView, media: MediaSummary | null): Promise<RemoveOutcome> {
  if (runs.has(effect.id)) return "cancelled";
  const path = media && resolveDecode(media).previewPath;
  if (!media || !path) return "not_ready";
  runs.set(effect.id, { progress: 0, cancel: () => {} });
  changed();
  let release: (() => void) | undefined;
  try {
    release = await acquireRenderResources(256);
    const { fromUs, toUs } = clipSpanUs(layer);
    const matte = await compute({ url: convertFileSrc(path), mediaId: media.id, fromUs: Math.max(0, fromUs - HANDLE_US), toUs: toUs + HANDLE_US }, effect.id);
    if (!matte) return "cancelled";
    await applyMatte(layer.id, effect.id, matte);
    return "done";
  } finally {
    release?.();
    runs.delete(effect.id);
    changed();
  }
}
