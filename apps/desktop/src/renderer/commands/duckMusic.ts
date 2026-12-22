// Duck music under speech: write gain keys on Music clips that dip while a
// Dialogue or Voiceover clip speaks (docs/features.md#duck-music). The result
// is ordinary gain automation, so both mixers, retiming and undo need nothing.

import { pauseDbFromAmp } from "../../shared/pauseLevel";
import {
  detectPauses,
  getProjectSettings,
  logEmit,
  updateParamTracksMulti,
  type AnimTrack,
  type LayerSummary,
  type PauseRegion,
} from "../ipc";
import { keyTimeUs } from "../../shared/keyframe";
import { GAIN_DB } from "../keyframe/descriptors";
import { liftToKeyframed, upsertKeyframe } from "../keyframe/edits";
import { currentOpenComposition, useProjectStore } from "../state/projectStore";
import { currentSelection, layerIdsOf } from "../state/selectionStore";

export const DUCK_DEPTH_DB = 12;
/// The fall ends where speech starts, so the first word is never masked.
export const DUCK_ATTACK_US = 200_000;
export const DUCK_RELEASE_US = 600_000;
/// Speech closer together than this stays under one dip, or the music pumps
/// between sentences. Longer than attack + release, so ramps never cross.
export const DUCK_HOLD_US = 1_500_000;

interface Span {
  start: number;
  end: number;
}

/// The stretches of `[start, end)` outside its pauses (sorted, disjoint).
export function speechSpans(start: number, end: number, pauses: readonly PauseRegion[]): Span[] {
  const out: Span[] = [];
  let at = start;
  for (const p of pauses) {
    if (p.t_start_us > at) out.push({ start: at, end: p.t_start_us });
    at = Math.max(at, p.t_end_us);
  }
  if (at < end) out.push({ start: at, end });
  return out;
}

/// Join spans less than `DUCK_HOLD_US` apart, across clips and speakers.
export function mergeSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < DUCK_HOLD_US) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

const duckedDb = (base: number) => Math.max(GAIN_DB.min ?? -Infinity, base - DUCK_DEPTH_DB);

const near = (a: number, b: number) => Math.abs(a - b) < 0.06; // gain is stored to 0.1 dB

/// A stored gain key sits on the nearest audio sample, 48 kHz.
const SAMPLE_US = 21;

/// Whether two gain tracks hold the same keys. Ids are minted on every run, and
/// a commit that only renames them is an undo step that undoes nothing.
function sameKeys(a: AnimTrack<number>, b: AnimTrack<number>): boolean {
  if (a.mode === "Static" || b.mode === "Static") return a.mode === "Static" && b.mode === "Static" && near(a.value, b.value);
  const other = b.value;
  return a.value.length === other.length
    && a.value.every((k, i) => Math.abs(keyTimeUs(k) - keyTimeUs(other[i]!)) <= SAMPLE_US && near(k.value, other[i]!.value));
}

/// The level a clip returns to between dips, or `null` when its keys were
/// authored by hand. A track that only visits a level and that level's dip is
/// an earlier duck and is replaced; a second run must not dip twice.
// ponytail: a hand-made fade between exactly those two levels reads as a duck; store a marker on the track if that ever bites.
export function duckBaseDb(track: AnimTrack<number>): number | null {
  if (track.mode === "Static") return track.value;
  const values = track.value.map((k) => k.value);
  const base = Math.max(...values);
  return values.every((v) => near(v, base) || near(v, duckedDb(base))) ? base : null;
}

/// The gain track of a clip on `[clip.start, clip.end)` under `speech`
/// (merged). Keys may fall outside the clip, as they do after a split: a clip
/// cut mid-ramp then meets its neighbour at the same level.
export function duckTrack(base: number, clip: Span, speech: readonly Span[]): AnimTrack<number> {
  const low = duckedDb(base);
  let track: AnimTrack<number> = { mode: "Static", value: base };
  for (const s of speech) {
    if (s.end + DUCK_RELEASE_US <= clip.start || s.start - DUCK_ATTACK_US >= clip.end) continue;
    for (const [t, db] of [
      [s.start - DUCK_ATTACK_US, base],
      [s.start, low],
      [s.end, low],
      [s.end + DUCK_RELEASE_US, base],
    ] as const) {
      const local = t - clip.start;
      track = track.mode === "Static" ? liftToKeyframed(db, local) : upsertKeyframe(track, local, db);
    }
  }
  return track;
}

type AudioLayer = LayerSummary & { params: Extract<LayerSummary["params"], { kind: "Audio" }> };

/// The selected Music clips, or every Music clip of the open composition when
/// none is selected. Locked ones are left alone.
function musicTargets(): AudioLayer[] {
  const music = (currentOpenComposition()?.tracks ?? [])
    .filter((track) => !track.locked)
    .flatMap((track) => track.layers)
    .filter((l): l is AudioLayer => l.params.kind === "Audio" && l.params.role === "music" && !l.locked);
  const selected = layerIdsOf(currentSelection());
  const picked = music.filter((l) => selected.has(l.id));
  return picked.length > 0 ? picked : music;
}

export function canDuckMusic(): boolean {
  return musicTargets().length > 0;
}

/// The Dialogue and Voiceover clips that sound. Solo is ignored: it is a
/// listening aid, and the keys outlive it.
// ponytail: speech inside a Group is not heard here; map its spans through the Group's window and rate when that is asked for.
function speechLayers(): AudioLayer[] {
  const muted = new Set(
    (useProjectStore.getState().summary?.audio_roles ?? []).filter((r) => r.muted).map((r) => r.role),
  );
  return (currentOpenComposition()?.tracks ?? [])
    .filter((track) => track.enabled && !track.muted)
    .flatMap((track) => track.layers)
    .filter(
      (l): l is AudioLayer =>
        l.params.kind === "Audio" &&
        l.enabled &&
        !l.params.mute &&
        (l.params.role === "dialogue" || l.params.role === "voiceover") &&
        !muted.has(l.params.role),
    );
}

function report(level: "info" | "warn", key: string, message: string, count?: number): void {
  void logEmit({
    level,
    category: { kind: "Project" },
    source: { kind: "User" },
    message,
    i18n_key: `log.${key}`,
    ...(count === undefined ? {} : { i18n_args: { count } }),
  });
}

/// One commit, one undo. Run again after moving speech: the old dips are
/// replaced, and a clip nobody speaks over any more returns to its flat level.
/// A rejected detection (a waveform still building) propagates before any
/// write, so no clip is ducked under half the speech.
export async function duckMusic(): Promise<void> {
  const music = musicTargets();
  const speech = speechLayers();
  if (music.length === 0) return;
  if (speech.length === 0) {
    report("warn", "duck_no_speech", "No Dialogue or Voiceover clip plays here");
    return;
  }
  // The threshold tuned for this project's voices in the Pauses section.
  const amp = (await getProjectSettings()).pause_review?.threshold_amp;
  const thresholdDb = amp === undefined ? null : pauseDbFromAmp(amp);
  const heard: Span[] = [];
  for (const l of speech) {
    const { pauses } = await detectPauses({
      layerId: l.id,
      minPauseUs: DUCK_HOLD_US,
      ...(thresholdDb === null ? {} : { thresholdDb }),
    });
    heard.push(...speechSpans(l.t_start_us, l.t_end_us, pauses));
  }
  const merged = mergeSpans(heard);

  const entries: [string, string, AnimTrack<number>][] = [];
  let ducked = 0;
  let kept = 0;
  for (const l of music) {
    const base = duckBaseDb(l.params.gain_db);
    if (base === null) {
      kept += 1;
      continue;
    }
    const next = duckTrack(base, { start: l.t_start_us, end: l.t_end_us }, merged);
    if (next.mode === "Keyframed") ducked += 1;
    if (sameKeys(next, l.params.gain_db)) continue;
    entries.push([l.id, GAIN_DB.paramKey, next]);
  }
  if (entries.length > 0) await updateParamTracksMulti(entries);
  if (kept > 0) report("warn", "duck_kept_keys", `Left ${kept} music clip(s) with their own gain keyframes`, kept);
  else if (ducked > 0) report("info", "duck_done", `Ducked ${ducked} music clip(s) under speech`, ducked);
  else report("info", "duck_nothing", "No speech plays over the music");
}
