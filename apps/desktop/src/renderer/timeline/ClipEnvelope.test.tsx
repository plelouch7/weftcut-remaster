// @vitest-environment jsdom
// The envelope's wiring: which presses it takes, and the one commit each
// gesture makes. The arithmetic is `envelopeGeometry.test.ts`.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "../i18n";
import type { AnimTrack, LayerSummary } from "../ipc";
import { isMac } from "../platform";
import { ClipEnvelope } from "./ClipEnvelope";

const ipc = vi.hoisted(() => ({
  updateLayerParams: vi.fn().mockResolvedValue(undefined),
  updateLayerParamTracks: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../ipc", async (original) => ({ ...(await original<typeof import("../ipc")>()), ...ipc }));

if (!window.PointerEvent) (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

const onClip = vi.fn();
type AudioParams = Extract<LayerSummary["params"], { kind: "Audio" }>;
function mount(gain: AnimTrack<number> = { mode: "Static", value: 0 }, interactive = true) {
  const v = {
    kind: "Audio", media_id: "m", media_label: "a.wav", src_in_us: 0, src_out_us: 4_000_000,
    gain_db: gain, pan: { mode: "Static", value: 0 }, fade_in_us: 0, fade_out_us: 0, mute: false, role: "dialogue",
  } as unknown as AudioParams;
  render(
    <div onPointerDown={onClip}>
      <ClipEnvelope layerId="a" v={v} widthPx={400} heightPx={100} durationUs={4_000_000}
        pxPerSec={100} interactive={interactive} fpsNum={25} fpsDen={1} />
    </div>,
  );
}
function drag(el: Element, dx: number, dy: number, mods = {}) {
  fireEvent.pointerDown(el, { button: 0, clientX: 100, clientY: 50, ...mods });
  fireEvent.pointerMove(window, { clientX: 100 + dx, clientY: 50 + dy });
}

it("writes a fade once, on release, and keeps the press from the clip", () => {
  mount();
  drag(screen.getByTestId("clip-fade-handle-in"), 100, 0);
  expect(ipc.updateLayerParams).not.toHaveBeenCalled();
  expect(screen.getByTestId("clip-fade-in").style.width).toBe("100px");
  fireEvent.pointerUp(window, { clientX: 200, clientY: 50 });
  expect(ipc.updateLayerParams.mock.calls).toEqual([["a", { kind: "Audio", fade_in_us: 1_000_000 }]]);
  expect(onClip).not.toHaveBeenCalled();
});

it("raises the volume by dragging the line up", () => {
  mount();
  drag(screen.getByTestId("clip-gain-line"), 0, -20);
  fireEvent.pointerUp(window, { clientX: 100, clientY: 30 });
  const [[layer, [[param, track]]]] = ipc.updateLayerParamTracks.mock.calls as [[string, [[string, AnimTrack<number>]]]];
  expect([layer, param, track.mode]).toEqual(["a", "gain_db", "Static"]);
  expect(track.value).toBeGreaterThan(0);
});

it("adds a key where the line is Mod-clicked", () => {
  mount();
  fireEvent.pointerDown(screen.getByTestId("clip-gain-line"), {
    button: 0, clientX: 100, clientY: 50, ...(isMac ? { metaKey: true } : { ctrlKey: true }),
  });
  fireEvent.pointerUp(window, { clientX: 100, clientY: 50 });
  expect(ipc.updateLayerParamTracks).toHaveBeenCalledWith("a", [
    ["gain_db", expect.objectContaining({ mode: "Keyframed", value: [expect.objectContaining({ t_us: 1_000_000, value: 0 })] })],
  ]);
});

it("writes nothing for a click, a wobble or an Escape", () => {
  mount();
  const line = screen.getByTestId("clip-gain-line");
  drag(line, 0, -2);
  fireEvent.pointerUp(window, { clientX: 100, clientY: 48 });
  drag(line, 0, -40);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("clip-envelope-readout")).toBeNull();
  expect(ipc.updateLayerParamTracks).not.toHaveBeenCalled();
});

it("offers no handle on a clip that is not selected", () => {
  mount(undefined, false);
  expect(screen.queryByTestId("clip-fade-handle-in")).toBeNull();
  expect(screen.getByTestId("clip-gain-line").className).not.toContain("pointer-events-auto");
});
