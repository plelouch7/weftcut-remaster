import { describe, expect, it } from "vitest";
import type { CompositionSummary, LayerSummary } from "../ipc";
import { resolveAnimated } from "../render/animated";
import { layerFrameAt } from "../preview/centerInFrame";
import { fractionAt, fractionsOverTime, onComposition, reframe, trackThrough, videoUnder, type TrackPoint } from "./subjectPath";

const still = (value: number) => ({ mode: "Static" as const, value });
const size = { w: 1920, h: 1080 };
function video(over: Record<string, unknown> = {}): LayerSummary {
  return {
    id: "video", enabled: true, locked: false, t_start_us: 1_000_000, t_end_us: 5_000_000, effects: [],
    params: {
      kind: "VideoClip", media_id: "m", src_in_us: 2_000_000, src_out_us: 6_000_000, crop: null, flip_h: false, flip_v: false,
      x: still(960), y: still(540), scale_x: still(1), scale_y: still(1), rotation_deg: still(0), anchor_x: still(0.5), anchor_y: still(0.5),
      ...over,
    },
  } as unknown as LayerSummary;
}
const fps = { num: 25, den: 1 };
/** A subject crossing the source from left to right, at the source's 25 fps. */
const points: TrackPoint[] = Array.from({ length: 100 }, (_, i) => ({ t_us: 2_000_000 + i * 40_000, x: 0.1 + i * 0.008, y: 0.5 }));

describe("subject path", () => {
  it("goes from a composition point to the source and back through a turned, flipped, scaled clip", () => {
    const layer = video({ flip_h: true, rotation_deg: still(30), scale_x: still(0.5), scale_y: still(0.7), x: still(300) });
    const f = fractionAt(layerFrameAt(layer, 1_000_000, size), { x: 420, y: 333 })!;
    const [back] = onComposition(layer, size, [{ tUs: 1_000_000, ...f }]);
    expect(back!.x).toBeCloseTo(420, 6);
    expect(back!.y).toBeCloseTo(333, 6);
  });

  it("reads, at each frame, the place in the picture that frame shows", () => {
    const path = fractionsOverTime(video(), points, 1_000_000, 5_000_000, fps);
    expect(path.map((s) => s.x)).toEqual(points.map((p) => p.x));
    expect(path[25]!.tUs).toBe(2_000_000);
  });

  it("holds the nearest place where nothing was tracked", () => {
    const path = fractionsOverTime(video(), points.slice(10, 20), 1_000_000, 5_000_000, fps);
    expect([path[0]!.x, path.at(-1)!.x]).toEqual([points[10]!.x, points[19]!.x]);
  });

  it("keeps few keys, and stays within the tolerance between them", () => {
    const path = fractionsOverTime(video(), points, 1_000_000, 5_000_000, fps).map((s, i) => ({ ...s, x: 100 * Math.sin(i / 12) }));
    const track = trackThrough(path, "x", 1_000_000, 0.5);
    if (track.mode !== "Keyframed") throw new Error("static");
    expect(track.value.length).toBeLessThan(path.length / 2);
    for (const s of path) expect(Math.abs(resolveAnimated(track, s.tUs - 1_000_000, 0) - s.x)).toBeLessThanOrEqual(0.5 + 1e-6);
  });

  it("fills a vertical frame, covers it throughout and keeps the subject in view", () => {
    const comp = { w: 1080, h: 1920 };
    const path = fractionsOverTime(video(), points, 1_000_000, 5_000_000, fps);
    const framed = reframe(video(), size, path, 3_000_000, comp)!;
    expect(framed.scale.x).toBeCloseTo(1920 / 1080, 6);
    const width = size.w * framed.scale.x;
    framed.path.forEach((s, i) => {
      expect(s.x - width / 2).toBeLessThanOrEqual(1e-6);
      expect(s.x + width / 2).toBeGreaterThanOrEqual(comp.w - 1e-6);
      expect(s.y).toBeCloseTo(960, 6);
      const subject = s.x + (path[i]!.x - 0.5) * width;
      expect(subject).toBeGreaterThan(0);
      expect(subject).toBeLessThan(comp.w);
    });
    // Away from the ends and the picture's edges, it is centred.
    expect(framed.path[50]!.x + (path[50]!.x - 0.5) * width).toBeCloseTo(comp.w / 2, 3);
  });

  it("finds the topmost shown video below the clip, and none above it", () => {
    const track = (layer: LayerSummary, enabled = true) => ({ id: layer.id, enabled, locked: false, layers: [layer] });
    const named = (id: string) => ({ ...video(), id });
    const text = { ...video(), id: "text", params: { ...video().params, kind: "Text" } } as LayerSummary;
    const comp = { tracks: [track(named("a")), track(named("b")), track(named("hidden"), false), track(text), track(named("above"))] } as unknown as CompositionSummary;
    const at = (point: { x: number; y: number }) => videoUnder(comp, "text", 2_000_000, point, () => size)?.id;
    expect(at({ x: 960, y: 540 })).toBe("b");
    expect(at({ x: -10, y: 540 })).toBeUndefined();
  });
});
