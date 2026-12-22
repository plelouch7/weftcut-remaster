// The samples behind a stretch of waveform, for zooms past what the peaks file
// holds (1000 peaks a second). Read from the conform the audio engine plays, so
// what is drawn is what is heard.
import { convertFileSrc } from "@/bridge/ipc";
import { ConformSource } from "../render/audio/conformSource";
import { layerFxState, readyAudioPath } from "../state/audioFxStore";
import { useProjectStore } from "../state/projectStore";
import type { WaveformSource } from "./tileEngine/WaveformTileProducer";

/// Where one stored peak starts to span more than the 1.5 px the strip aims for
/// (`chooseLevel`), so the samples show more than the peaks do.
export const PCM_MIN_PX_PER_SEC = 1500;

/// `loUs`/`hiUs` are the exact times of the first sample and of the end: the
/// request rounded out to whole samples. Null when the media has no conform.
export async function readPcmWindow(
  source: WaveformSource,
  loUs: number,
  hiUs: number,
): Promise<{ pcm: Float32Array[]; loUs: number; hiUs: number } | null> {
  const baked = source.waveformKey !== source.mediaId && source.layerId !== undefined
    ? readyAudioPath(layerFxState(source.layerId))
    : null;
  const path = baked ?? useProjectStore.getState().mediaById.get(source.mediaId)?.conform_path;
  if (!path) return null;
  const conform = await ConformSource.open(convertFileSrc(path));
  const perUs = conform.header.sampleRate / 1_000_000;
  const start = Math.max(0, Math.floor(loUs * perUs));
  // One sample past the end, so the curve runs on to the window's edge.
  const end = Math.max(start, Math.ceil(hiUs * perUs)) + 1;
  return { pcm: await conform.readWindow(start, end - start), loUs: start / perUs, hiUs: end / perUs };
}
