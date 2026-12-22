import { describe, expect, it } from "vitest";
import type { AnimTrack } from "../ipc";
import { draggedFadeUs, GAIN_AXIS, gainTravelDb, movedGainKey, raisedGain, withGainKey } from "./envelopeGeometry";
import { overviewWindow, zoomForWindowEnd } from "./overview";
import { MAX_PX_PER_SEC } from "./geometry";

const FPS = { fpsNum: 25, fpsDen: 1 };
const CLIP = { pxPerSec: 100, durationUs: 4_000_000, ...FPS };

function keyed(...keys: [number, number][]): Extract<AnimTrack<number>, { mode: "Keyframed" }> {
  let track: AnimTrack<number> = { mode: "Static", value: 0 };
  for (const [tUs, db] of keys) track = withGainKey(track, tUs, db)!.track;
  if (track.mode !== "Keyframed") throw new Error("no keys");
  return track;
}
const shape = (t: AnimTrack<number>) => (t.mode === "Static" ? t.value : t.value.map((k) => [k.t_us, k.value]));

describe("fade handles", () => {
  it("lengthen towards the clip's middle from either end, on whole frames", () => {
    const at = (edge: "in" | "out", dxPx: number) => draggedFadeUs({ ...CLIP, edge, fromUs: 0, dxPx, otherUs: 0 });
    expect(at("in", 101)).toBe(1_000_000);
    expect(at("out", -101)).toBe(1_000_000);
    expect(at("in", -50)).toBe(0);
  });
  it("stop where the other fade begins", () => {
    expect(draggedFadeUs({ ...CLIP, edge: "in", fromUs: 0, dxPx: 9_999, otherUs: 1_000_000 })).toBe(3_000_000);
  });
});

describe("gain line", () => {
  it("raises when dragged up, a tenth as far when fine", () => {
    const db = gainTravelDb(-10, 100, false);
    expect(db).toBeGreaterThan(0);
    expect(gainTravelDb(-10, 100, true)).toBeCloseTo(db / 10);
  });
  it("stays on its axis, and a keyed one keeps its shape there", () => {
    expect(shape(raisedGain({ mode: "Static", value: 0 }, 999, false))).toBe(GAIN_AXIS.vmax);
    const raised = raisedGain(keyed([0, 0], [1_000_000, -6]), 999, false);
    expect(shape(raised)).toEqual([[0, GAIN_AXIS.vmax], [1_000_000, GAIN_AXIS.vmax - 6]]);
  });
  it("never pushes a key already past the axis further, nor pulls it back unasked", () => {
    const below = keyed([0, -60], [1_000_000, 0]);
    expect(shape(raisedGain(below, 0, false))).toEqual(shape(below));
    expect(shape(raisedGain(below, -5, false))).toEqual(shape(below));
  });
  it("keeps a dragged key between its neighbours and inside the clip", () => {
    const track = keyed([0, 0], [1_000_000, 0], [2_000_000, 0]);
    const move = (i: number, dxPx: number) =>
      shape(movedGainKey({ ...CLIP, track, id: track.value[i]!.id, dxPx, db: -3, fine: false }));
    expect(move(1, 9_999)).toEqual([[0, 0], [1_960_000, -3], [2_000_000, 0]]);
    expect(move(1, -9_999)).toEqual([[0, 0], [40_000, -3], [2_000_000, 0]]);
    expect(move(2, 9_999)).toEqual([[0, 0], [1_000_000, 0], [3_960_000, -3]]);
  });
});

describe("overview window", () => {
  const view = { scrollLeftPx: 1000, pxPerSec: 100, viewportWidthPx: 500, contentSec: 60 };
  it("is the span the lanes show, cut at the composition's end", () => {
    expect(overviewWindow(view)).toEqual({ startSec: 10, endSec: 15 });
    expect(overviewWindow({ ...view, scrollLeftPx: 5800 })).toEqual({ startSec: 58, endSec: 60 });
  });
  it("zooms in when an end is dragged inwards and out when dragged outwards", () => {
    const zoom = (end: "start" | "end", dxSec: number) => zoomForWindowEnd({ ...view, end, dxSec });
    expect(zoom("end", 5)).toBe(50);
    expect(zoom("start", -5)).toBe(50);
    expect(zoom("start", 2.5)).toBe(200);
    expect(zoom("end", -99)).toBe(MAX_PX_PER_SEC);
  });
});
