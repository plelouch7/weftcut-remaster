import { contentAtUs, pictureAtUs, isVariableSpeed, layerRateNumber } from '../layerTiming';
import { approximateTime } from '../timeMapping';
// The single source of truth for "which VideoClip layers does export decode?"
// Both the export Worker's decode loop (exportWorker.ts `activeVideoClips`)
// and the export-readiness gate (app/useExportFlow.ts and worker/runExport.ts,
// which scope the gate via `referencedVideoMediaIds`) select from this. They
// MUST stay in lockstep: if the gate selects a different set than the Worker
// decodes, an undecodable source either reaches the Worker un-gated (the scary
// failure returns) or the export hangs on a proxy it never needed.
//
// The selection recurses into Groups (`compositionWalk.ts`), so a clip inside
// one is reported at its MAPPED root time and with the source trim its Group's
// window implies — which is what lets the Worker and the export-mode
// Compositor derive the same `exportHandleKey` for it.

import type { LayerSummary, ProjectSummary } from "../ipc";
import { forEachLayerInTime, instanceKey, type PlacedLayer } from "./compositionWalk";

type VideoClipSummaryParams = Extract<LayerSummary["params"], { kind: "VideoClip" }>;

export interface ActiveVideoLayer {
  /// Per-instance identity: the bare layer id at the root, path-prefixed
  /// inside a Group (`instanceKey`), so two placements of one Group are two
  /// decode positions rather than one contested key.
  layerId: string;
  mediaId: string;
  /// ROOT-time placement, clipped by every enclosing Group's window.
  tStartUs: number;
  tEndUs: number;
  /// Source-in for THAT placement: the authored `src_in_us` advanced by
  /// whatever the clipping cut off the head.
  srcInUs: number;
  rate?: number;
  /// Source time at a ROOT time, for a variable-speed clip: `srcInUs` and one
  /// `rate` cannot say it. Rising, so an interval maps end to end.
  sourceAt?: (tUs: number) => number;
}

/// The part of a clip's timing its export decode pipeline is keyed by.
export type DecodePlacement = Pick<ActiveVideoLayer, "layerId" | "mediaId" | "tStartUs" | "srcInUs" | "rate" | "sourceAt">;

/// Read a placed clip the one way the Worker, the resource plan and the
/// export-mode Compositor all key by.
export function decodePlacement(
  params: VideoClipSummaryParams,
  layerId: string,
  placed: Pick<PlacedLayer, "tStartUs" | "headUs" | "clock">,
): DecodePlacement {
  const clockRate = placed.clock ? approximateTime(placed.clock.rate) : 1;
  const at = { layerId, mediaId: params.media_id, tStartUs: placed.tStartUs, srcInUs: contentAtUs(params, placed.headUs) };
  if (isVariableSpeed(params))
    return { ...at, sourceAt: (tUs) => pictureAtUs(params, placed.headUs + (tUs - placed.tStartUs) * clockRate, clockRate) };
  const rate = layerRateNumber(params) * clockRate;
  return rate === 1 ? at : { ...at, rate };
}

/// Source time whose picture a placed clip shows at ROOT time `tUs`
/// (`pictureAtUs`).
export function decodeSourceAt(l: DecodePlacement, tUs: number): number {
  return l.sourceAt ? l.sourceAt(tUs) : l.srcInUs + (tUs + 1 - l.tStartUs) * (l.rate ?? 1) + 1;
}

/// Every enabled VideoClip layer on an enabled track whose interval overlaps
/// [aUs, bUs] (bUs INCLUSIVE — matches the Worker's per-chunk call, which
/// passes `chunkEndUs` as an inclusive PTS). Audio/Image/Text/etc. are not
/// WebCodecs-video-decoded and are excluded.
export function selectActiveVideoLayers(
  summary: ProjectSummary,
  aUs: number,
  bUs: number,
): ActiveVideoLayer[] {
  const out: ActiveVideoLayer[] = [];
  // Export renders the ROOT (compositionAnchorStore.ts); the walk descends from
  // there through every Group placed on it. `bUs` is inclusive and the walk's
  // range half-open, hence the +1.
  forEachLayerInTime(summary, summary.root_id, aUs, bUs + 1, 0, (placed) => {
    const { layer } = placed;
    if (layer.params.kind !== "VideoClip") return;
    out.push({
      ...decodePlacement(layer.params, instanceKey(placed.path, layer.id), placed),
      tEndUs: placed.tEndUs,
    });
  });
  return out;
}

/// Distinct video media ids the export of [startUs, endUs) will decode.
/// `endUs` is the half-open range end; pass `endUs - 1` to the inclusive
/// selector so the boundary matches the Worker's chunk math exactly.
export function referencedVideoMediaIds(
  summary: ProjectSummary,
  startUs: number,
  endUs: number,
): Set<string> {
  return new Set(
    selectActiveVideoLayers(summary, startUs, endUs - 1).map((l) => l.mediaId),
  );
}
