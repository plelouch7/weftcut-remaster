// `audio.pitch` — moves the voice up or down without changing its length.
// See ADR 0063 and docs/audio.md § Clip effects.

import type { AudioEffectDescriptor } from "./catalog";
import { CONFORM_SAMPLE_RATE } from "./conform";
import { reqParam } from "./graph";

export const PITCH: AudioEffectDescriptor = {
  kind: "audio.pitch",
  version: 1,
  nameI18nKey: "effects.audio_pitch.name",
  descI18nKey: "effects.audio_pitch.desc",
  category: "audio",
  params: {
    semitones: { default: 0, range: [-12, 12], step: 0.5 },
  },
  isComplete: () => true,
  measurements: () => [],

  /// Playing at another rate moves the pitch and `atempo` gives the time back.
  /// `atempo` ends a few samples off, so the result is padded and mixed under a
  /// silent copy of the input, whose length `duration=first` keeps: the bake
  /// primitive refuses any other length. An octave either way is as far as one
  /// `atempo` goes.
  buildStage(params, labels) {
    const rate = Math.round(CONFORM_SAMPLE_RATE * 2 ** (reqParam(params, "semitones") / 12));
    const a = `${labels.tag}a`;
    const b = `${labels.tag}b`;
    const z = `${labels.tag}z`;
    const p = `${labels.tag}p`;
    return (
      `[${labels.in}]asplit[${a}][${b}];[${a}]volume=0[${z}];` +
      `[${b}]asetrate=${rate},aresample=${CONFORM_SAMPLE_RATE},` +
      `atempo=${(CONFORM_SAMPLE_RATE / rate).toFixed(9)},apad[${p}];` +
      `[${z}][${p}]amix=inputs=2:duration=first:normalize=0[${labels.out}]`
    );
  },
};
