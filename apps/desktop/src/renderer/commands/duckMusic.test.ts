// Where the music dips, what a second run does to it, and which clips are read
// and written.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AnimTrack, LayerSummary, TrackSummary } from "../ipc";
import { resolveAnimated } from "../render/animated";
import { useProjectStore } from "../state/projectStore";
import { clearLayerSelection, setLayerSelection } from "../state/selectionStore";
import { summaryFixture } from "../testing/summaryFixture";
import {
  canDuckMusic, DUCK_ATTACK_US, DUCK_DEPTH_DB, DUCK_HOLD_US, DUCK_RELEASE_US,
  duckBaseDb, duckMusic, duckTrack, mergeSpans, speechSpans,
} from "./duckMusic";

type Entry = [string, string, AnimTrack<number>];
const mocks = vi.hoisted(() => ({
  detect: vi.fn(), commit: vi.fn(), log: vi.fn(), settings: vi.fn(),
}));
vi.mock("../ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ipc")>()),
  detectPauses: mocks.detect,
  updateParamTracksMulti: mocks.commit,
  logEmit: mocks.log,
  getProjectSettings: mocks.settings,
}));

const S = 1_000_000;
const flat = (value: number): AnimTrack<number> => ({ mode: "Static", value });
const audio = (id: string, role: string, start: number, end: number, over: Partial<LayerSummary> = {}, gain = flat(0)): LayerSummary => ({
  id, kind: "Audio", label: id, t_start_us: start, t_end_us: end, enabled: true, locked: false,
  color_hint: "", effects: [], params: { kind: "Audio", role, gain_db: gain, mute: false } as unknown as LayerSummary["params"], ...over,
});
const track = (id: string, layers: LayerSummary[], over: Partial<TrackSummary> = {}): TrackSummary =>
  ({ id, kind: "Audio", label: id, enabled: true, locked: false, muted: false, solo: false, role: null, transient: true, layers, ...over });
const load = (tracks: TrackSummary[]) => useProjectStore.getState().apply(summaryFixture({ root: { duration_us: 60 * S, tracks } }));
const committed = () => mocks.commit.mock.calls[0]![0] as Entry[];

beforeEach(() => {
  mocks.detect.mockResolvedValue({ pauses: [], noise_floor_db: null, peaks_source: "raw" });
  mocks.settings.mockResolvedValue({ pause_review: null });
  mocks.commit.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.resetAllMocks();
  clearLayerSelection();
  useProjectStore.getState().apply(null);
});

it("reads speech as what lies between pauses, and joins what is close", () => {
  const spans = speechSpans(0, 10 * S, [{ t_start_us: 0, t_end_us: S }, { t_start_us: 4 * S, t_end_us: 7 * S }]);
  expect(spans).toEqual([{ start: S, end: 4 * S }, { start: 7 * S, end: 10 * S }]);
  expect(mergeSpans([{ start: 9 * S, end: 10 * S }, { start: 0, end: 5 * S }, { start: S, end: 2 * S }, { start: 5 * S + DUCK_HOLD_US - 1, end: 8 * S }]))
    .toEqual([{ start: 0, end: 10 * S }]);
  expect(mergeSpans([{ start: 0, end: S }, { start: S + DUCK_HOLD_US, end: 4 * S }])).toHaveLength(2);
});

it("is fully down for all the speech and back at its level outside the ramps", () => {
  const clip = { start: 2 * S, end: 30 * S };
  const t = duckTrack(-6, clip, [{ start: 10 * S, end: 12 * S }]);
  const at = (us: number) => resolveAnimated(t, us - clip.start, 0);
  expect(at(10 * S - DUCK_ATTACK_US)).toBeCloseTo(-6);
  expect(at(10 * S)).toBeCloseTo(-6 - DUCK_DEPTH_DB);
  expect(at(11 * S)).toBeCloseTo(-6 - DUCK_DEPTH_DB);
  expect(at(12 * S)).toBeCloseTo(-6 - DUCK_DEPTH_DB);
  expect(at(12 * S + DUCK_RELEASE_US)).toBeCloseTo(-6);
  expect(at(29 * S)).toBeCloseTo(-6);
});

it("starts ducked under speech already running, and ignores speech elsewhere", () => {
  const clip = { start: 5 * S, end: 8 * S };
  expect(resolveAnimated(duckTrack(0, clip, [{ start: 4 * S, end: 6 * S }]), 0, 0)).toBeCloseTo(-DUCK_DEPTH_DB);
  expect(duckTrack(0, clip, [{ start: 0, end: S }, { start: 20 * S, end: 21 * S }])).toEqual(flat(0));
});

it("finds the level under its own dips, near the gain floor too, and none under authored keys", () => {
  const clip = { start: 0, end: 20 * S };
  const speech = [{ start: 5 * S, end: 6 * S }];
  expect(duckBaseDb(duckTrack(-6, clip, speech))).toBe(-6);
  expect(duckBaseDb(duckTrack(-25, clip, speech))).toBe(-25);
  const own = duckTrack(0, clip, speech);
  if (own.mode !== "Keyframed") throw new Error("not keyed");
  own.value[1]!.value = -3;
  expect(duckBaseDb(own)).toBeNull();
});

it("ducks every unlocked music clip in one commit, hearing only speech that sounds", async () => {
  load([
    track("a", [audio("voice", "dialogue", 5 * S, 10 * S), audio("off", "dialogue", 20 * S, 25 * S, { enabled: false })]),
    track("b", [audio("vo", "voiceover", 30 * S, 35 * S), audio("fx", "sfx", 40 * S, 45 * S)]),
    track("muted", [audio("silent", "dialogue", 50 * S, 55 * S)], { muted: true }),
    track("m", [audio("m1", "music", 0, 28 * S), audio("m2", "music", 28 * S, 60 * S)]),
    track("locked", [audio("m3", "music", 0, 60 * S)], { locked: true }),
  ]);
  await duckMusic();
  expect(mocks.detect.mock.calls.map(([a]) => a.layerId)).toEqual(["voice", "vo"]);
  expect(mocks.commit).toHaveBeenCalledTimes(1);
  expect(committed().map(([id, key]) => [id, key])).toEqual([["m1", "gain_db"], ["m2", "gain_db"]]);
});

it("ducks only the selected music clip, at the project's own threshold", async () => {
  mocks.settings.mockResolvedValue({ pause_review: { threshold_amp: 0.01, min_pause_us: S, pad_us: 0 } });
  load([track("a", [audio("voice", "dialogue", 5 * S, 10 * S)]), track("m", [audio("m1", "music", 0, 20 * S), audio("m2", "music", 20 * S, 40 * S)]), track("n", [audio("m3", "music", 0, 40 * S)])]);
  setLayerSelection("m3", ["m3"]);
  await duckMusic();
  expect(committed().map(([id]) => id)).toEqual(["m3"]);
  expect(mocks.detect.mock.calls[0]![0]).toMatchObject({ thresholdDb: -40 });
});

it("flattens its own dips once the speech is gone, and keeps authored keys", async () => {
  const old = duckTrack(-6, { start: 0, end: 20 * S }, [{ start: 5 * S, end: 6 * S }]);
  const authored = structuredClone(old);
  if (authored.mode === "Keyframed") authored.value[1]!.value = -2;
  load([
    track("a", [audio("voice", "dialogue", 50 * S, 55 * S)]),
    track("m", [audio("mine", "music", 0, 20 * S, {}, old)]),
    track("n", [audio("theirs", "music", 0, 20 * S, {}, authored)]),
  ]);
  await duckMusic();
  expect(committed()).toEqual([["mine", "gain_db", flat(-6)]]);
  expect(mocks.log.mock.calls[0]![0]).toMatchObject({ level: "warn", i18n_key: "log.duck_kept_keys", i18n_args: { count: 1 } });
});

it("commits nothing when the dips are already there, so the next undo is a real one", async () => {
  const dips = duckTrack(0, { start: 0, end: 20 * S }, [{ start: 5 * S, end: 10 * S }]);
  // Stored keys sit on the audio sample nearest the time that was written.
  if (dips.mode === "Keyframed") for (const k of dips.value) k.t_us += 6;
  load([track("a", [audio("voice", "dialogue", 5 * S, 10 * S)]), track("m", [audio("m1", "music", 0, 20 * S, {}, dips)])]);
  await duckMusic();
  expect(mocks.commit).not.toHaveBeenCalled();
  expect(mocks.log.mock.calls[0]![0]).toMatchObject({ i18n_key: "log.duck_done", i18n_args: { count: 1 } });
});

it("writes nothing when a detection is refused, and is offered only with music", async () => {
  load([track("a", [audio("voice", "dialogue", 0, 5 * S)])]);
  expect(canDuckMusic()).toBe(false);
  load([track("a", [audio("voice", "dialogue", 0, 5 * S)]), track("m", [audio("m1", "music", 0, 20 * S)])]);
  expect(canDuckMusic()).toBe(true);
  mocks.detect.mockRejectedValue(new Error("waveform not generated yet"));
  await expect(duckMusic()).rejects.toThrow("waveform");
  expect(mocks.commit).not.toHaveBeenCalled();
});
