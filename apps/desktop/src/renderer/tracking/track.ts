// Following a subject picked in the preview (ADR 0205): pick it, track it in the
// video that shows it, and commit the keyframes in one undo step.
import { trackMotion, updateLayerParamTracks, type AnimTrack, type CompositionSummary, type EffectView, type LayerSummary } from "../ipc";
import { pickColor } from "../colorpick/pickColor";
import { contentAtUs, pictureAtUs } from "../layerTiming";
import { layerFrameAt } from "../preview/centerInFrame";
import { getGizmoProbe } from "../preview/gizmoProbeRegistry";
import type { Pt } from "../preview/gizmoGeometry";
import { useProjectStore } from "../state/projectStore";
import { fractionAt, fractionsOverTime, onComposition, reframe, trackThrough, videoUnder, type Sample, type Size } from "./subjectPath";

/** Side of the square followed, as a share of the picture's short side. */
const SUBJECT = 0.12;

export type TrackOutcome = "done" | "lost" | "no_video" | "cancelled";

function find(layerId: string): { comp: CompositionSummary; layer: LayerSummary } | null {
  for (const comp of Object.values(useProjectStore.getState().summary?.compositions ?? {}))
    for (const track of comp.tracks) for (const layer of track.layers) if (layer.id === layerId) return { comp, layer };
  return null;
}

const sizeOf = (id: string): Size | null => getGizmoProbe()?.naturalSizeOf(id) ?? null;

/** Track what `point` shows at `tUs` through `[fromUs, toUs)`. */
async function subject(comp: CompositionSummary, video: LayerSummary, size: Size, point: Pt, tUs: number, fromUs: number, toUs: number): Promise<{ path: Sample[]; lost: boolean } | null> {
  const at = fractionAt(layerFrameAt(video, tUs, size), point);
  if (!at) return null;
  const params = video.params as Parameters<typeof pictureAtUs>[0];
  const side = SUBJECT * Math.min(size.w, size.h);
  const { points, lost } = await trackMotion(
    video.id,
    Math.floor(contentAtUs(params, fromUs - video.t_start_us)),
    Math.ceil(contentAtUs(params, toUs - video.t_start_us)),
    Math.floor(pictureAtUs(params, tUs - video.t_start_us)),
    { ...at, width: side / size.w, height: side / size.h },
  );
  return { path: fractionsOverTime(video, points, fromUs, toUs, { num: comp.fps_num, den: comp.fps_den }), lost };
}

/** Pick a subject at `tUs`, then make the clip follow it, or `effect`, a mask on it. */
export async function followSubject(layerId: string, tUs: number, hint: string, onPicked: () => void, effect?: EffectView): Promise<TrackOutcome> {
  const point = (await pickColor({ pointHint: hint }))?.at;
  const found = find(layerId);
  if (!point || !found) return "cancelled";
  const { comp, layer } = found;
  // A mask on a video is laid on that video's own picture.
  const own = effect !== undefined && layer.params.kind === "VideoClip";
  const video = own ? layer : videoUnder(comp, layerId, tUs, point, sizeOf);
  const size = video && sizeOf(video.id);
  if (!video || !size) return "no_video";
  onPicked();
  const fromUs = Math.max(layer.t_start_us, video.t_start_us), toUs = Math.min(layer.t_end_us, video.t_end_us);
  const tracked = await subject(comp, video, size, point, tUs, fromUs, toUs);
  if (!tracked) return "no_video";
  const placed = own ? tracked.path : onComposition(video, size, tracked.path);
  let path: Sample[], keys: [string, string], tolerance: number;
  if (effect) {
    // Mask centres are percent of the clip, which for a colour or adjustment
    // clip is the whole composition.
    const [w, h] = own ? [1, 1] : [comp.width, comp.height];
    const percent = (v: number) => Math.min(200, Math.max(-100, v * 100));
    path = placed.map((s) => ({ tUs: s.tUs, x: percent(s.x / w), y: percent(s.y / h) }));
    keys = [`effects[${effect.id}].params[x]`, `effects[${effect.id}].params[y]`];
    tolerance = 0.05;
  } else {
    // The clip keeps the distance it has from the subject now.
    const here = layerFrameAt(layer, tUs, { w: 1, h: 1 });
    const now = placed.filter((s) => s.tUs <= tUs).at(-1) ?? placed[0]!;
    path = placed.map((s) => ({ tUs: s.tUs, x: here.x + s.x - now.x, y: here.y + s.y - now.y }));
    keys = ["x", "y"];
    tolerance = 0.5;
  }
  await updateLayerParamTracks(layerId, [
    [keys[0], trackThrough(path, "x", layer.t_start_us, tolerance)],
    [keys[1], trackThrough(path, "y", layer.t_start_us, tolerance)],
  ]);
  return tracked.lost ? "lost" : "done";
}

/** Pick a subject in a video clip, then fill the frame with the clip and keep
 *  the subject in view. */
export async function reframeOnSubject(layerId: string, tUs: number, hint: string, onPicked: () => void): Promise<TrackOutcome> {
  const point = (await pickColor({ pointHint: hint }))?.at;
  const found = find(layerId);
  const size = sizeOf(layerId);
  if (!point || !found) return "cancelled";
  if (!size) return "no_video";
  const { comp, layer } = found;
  onPicked();
  const tracked = await subject(comp, layer, size, point, tUs, layer.t_start_us, layer.t_end_us);
  const framed = tracked && reframe(layer, size, tracked.path, tUs, { w: comp.width, h: comp.height });
  if (!framed) return "no_video";
  const still = (value: number): AnimTrack<number> => ({ mode: "Static", value });
  await updateLayerParamTracks(layerId, [
    ["scale_x", still(framed.scale.x)],
    ["scale_y", still(framed.scale.y)],
    ["x", trackThrough(framed.path, "x", layer.t_start_us, 0.5)],
    ["y", trackThrough(framed.path, "y", layer.t_start_us, 0.5)],
  ]);
  return tracked.lost ? "lost" : "done";
}
