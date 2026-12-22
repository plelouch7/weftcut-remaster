// Which clips Freeze frame hands the actor; the edit is
// `main/state/__tests__/freeze-frame.test.ts`'s.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { LayerSummary, TrackSummary } from "../ipc";
import { setPlayheadTimeUs } from "../state/playheadStore";
import { useProjectStore } from "../state/projectStore";
import { clearLayerSelection, setLayerSelection } from "../state/selectionStore";
import { summaryFixture } from "../testing/summaryFixture";
import { freezeFrame } from "./freezeFrame";

const sent = vi.fn(async (_args: unknown) => {});
vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return { ...actual, freezeFrameAt: (args: unknown) => sent(args) };
});

const S = 1_000_000;
const layer = (id: string, kind: string): LayerSummary => ({
  id, kind, label: id, t_start_us: 0, t_end_us: 4 * S, enabled: true, locked: false,
  color_hint: "#888", params: { kind } as LayerSummary["params"], effects: [],
});
const track = (id: string, layers: LayerSummary[]): TrackSummary =>
  ({ id, kind: "Video", label: id, enabled: true, locked: false, muted: false, solo: false, role: "a-roll", transient: false, layers });

beforeEach(() => {
  useProjectStore.getState().apply(summaryFixture({
    root: {
      duration_us: 4 * S,
      tracks: [track("t", [layer("sound", "Audio"), layer("video", "VideoClip")]), track("u", [layer("title", "Text")])],
      links: [{ id: "l", layer_ids: ["sound", "video"] }],
    },
  }));
  setPlayheadTimeUs(S);
});
afterEach(() => {
  sent.mockClear();
  clearLayerSelection();
  useProjectStore.getState().apply(null);
});

it("freezes the video under the playhead and leaves the title over it alone", async () => {
  await freezeFrame();
  expect(sent.mock.calls).toEqual([[{ layerIds: ["video"], atTUs: S, durationUs: 3 * S, escapeLink: false }]]);
});

it("freezes the video of a selected sound, and nothing for a selected title", async () => {
  setLayerSelection("sound", ["sound"]);
  await freezeFrame();
  expect(sent.mock.calls).toMatchObject([[{ layerIds: ["video"] }]]);
  sent.mockClear();
  setLayerSelection("title", ["title"]);
  await freezeFrame();
  expect(sent).not.toHaveBeenCalled();
});
