// @vitest-environment jsdom
// The zooms past the peaks file: how far in the view goes, what the ruler reads
// there, and what is drawn from the samples.
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RENDER_TILE_PX } from "../../shared/tuning";
import { MAX_PX_PER_SEC } from "./geometry";
import { useStripSegments } from "./hooks/useSegmentVisibility";
import { columnExtremes } from "./pcmDraw";
import { computeRulerModel } from "./rulerModel";
import { PaintWindowContext } from "./WindowedLane";
import { maxPxPerSec } from "./zoom";

afterEach(() => vi.unstubAllGlobals());

describe("maxPxPerSec", () => {
  const minutes = (n: number) => n * 60_000_000;

  it("reaches sample level on a short project", () => {
    expect(maxPxPerSec(minutes(0.5))).toBe(MAX_PX_PER_SEC);
  });

  it("keeps a long project's lane as wide in device pixels at every display scale", () => {
    const laneDevicePx = [1, 1.5, 2].map((dpr) => {
      vi.stubGlobal("devicePixelRatio", dpr);
      return maxPxPerSec(minutes(60)) * 3600 * dpr;
    });
    for (const px of laneDevicePx) expect(px).toBeCloseTo(laneDevicePx[0]!, 3);
  });
});

describe("ruler inside a frame", () => {
  const at = (pxPerSec: number, scrollLeftPx = 0) => computeRulerModel({
    fpsNum: 25, fpsDen: 1, pxPerSec, totalSec: 60, scrollLeftPx, viewportWidthPx: 1000, overscanPx: 0,
  }).ticks;

  it("always has a label in view, however far in", () => {
    for (const pxPerSec of [4_000, 20_000, 96_000, MAX_PX_PER_SEC]) {
      for (const offset of [0, 0.31, 0.73]) {
        const left = (10 + offset * 0.04) * pxPerSec;
        const seen = at(pxPerSec, left).filter((tick) => tick.label && tick.xPx >= left && tick.xPx <= left + 1000);
        expect(seen.length, `${pxPerSec} px/s, ${offset} of a frame in`).toBeGreaterThan(0);
      }
    }
  });

  it("keeps every frame on its own tick and its labels apart", () => {
    const ticks = at(20_000);
    expect(ticks.map((tick) => tick.frame)).toEqual([...ticks.map((tick) => tick.frame)].sort((a, b) => a - b));
    expect(new Set(ticks.map((tick) => tick.frame)).size).toBe(ticks.length);
    expect(ticks.find((tick) => tick.frame === 1)?.tUs).toBe(40_000);
    const labelled = ticks.filter((tick) => tick.label).map((tick) => tick.xPx);
    labelled.slice(1).forEach((x, i) => expect(x - labelled[i]!).toBeGreaterThanOrEqual(80 - 1e-6));
  });
});

describe("columnExtremes", () => {
  it("joins neighbouring columns, so a steep wave stays one shape", () => {
    const steep = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 1 : -1));
    const { lo, hi } = columnExtremes(steep, 16, 0, 4);
    for (let px = 1; px < 15; px++) expect(hi[px]).toBeGreaterThanOrEqual(lo[px - 1]!);
    expect(Math.min(...lo)).toBe(-1);
  });

  it("draws nothing outside the samples it has", () => {
    const { lo, hi } = columnExtremes(Float32Array.of(0.5, 0.5), 4, -8, 4);
    expect([hi[0], lo[0]]).toEqual([0, 0]);
  });
});

describe("useStripSegments", () => {
  const inWindow = (startUs: number, endUs: number) => ({
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(PaintWindowContext.Provider, { value: { startUs, endUs, retained: [] } }, children),
  });

  it("mounts what covers the window, not the length of the clip", () => {
    const pxPerSec = 20_000;
    const clipStartUs = 5_000_000;
    const { result } = renderHook(
      () => useStripSegments(600 * pxPerSec, clipStartUs, pxPerSec), inWindow(65_000_000, 65_100_000));
    const segments = result.current;
    // 60 s into the clip, 2000 px wide.
    expect(segments[0]!.startPx).toBeLessThanOrEqual(60 * pxPerSec);
    expect(segments.at(-1)!.startPx + RENDER_TILE_PX).toBeGreaterThanOrEqual(60 * pxPerSec + 2000);
    expect(segments.length).toBeLessThan(6);
  });

  it("mounts the whole strip outside a lane", () => {
    const { result } = renderHook(() => useStripSegments(3 * RENDER_TILE_PX + 1, 0, 80));
    expect(result.current.map((s) => s.widthPx)).toEqual([RENDER_TILE_PX, RENDER_TILE_PX, RENDER_TILE_PX, 1]);
  });
});
