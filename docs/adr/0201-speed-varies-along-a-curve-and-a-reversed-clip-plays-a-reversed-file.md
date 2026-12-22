---
status: accepted
---

# Speed varies along a curve, and a reversed clip plays a reversed file

Date: 2026-12-22

## Context

ADR 0092 gave every temporal clip one positive rate. Two things an editor
expects were left out: a speed that changes inside a clip, and a clip that plays
backwards. Every reader of source time already goes through the clip's time map,
so a map that is not a straight line reaches all of them. A map that runs
backwards does not: the preview decoders, the export decoder and the audio
mixer all read forward, and stepping back through a GOP costs a decode of that
GOP per picture.

## Decision

- **`time_map` has a second kind, `Curve`**: knots of whole µs, straight between
  them, both coordinates strictly rising. The rates between knots are derived,
  never stored, so the map has no rounding to accumulate. `offset_us` says where
  the clip's start sits on the knots' clock; a trim or a split moves it and
  leaves the knots alone, so each piece keeps playing what it played.
- **Authored as speeds at fractions of the content** (2 to 16 points, 0.05× to
  20×), straight between points, and written as 65 equal slices of content. The
  length follows from the speeds and snaps to the clip's grid. A rate replaces a
  curve; a target duration stretches it and keeps its shape.
- **Video and Audio only.** A Group's clock composes rational rates (ADR 0092)
  and a Motif's animation has its own timing, so both refuse a curve
  (`ConstantOnly`).
- **Keys and fades stay on their picture.** At one rate that is a scale; along a
  curve each key goes to the instant its content now plays.
- **Sound follows the curve** in the immutable stems of ADR 0092: overlap-add at
  a varying step when pitch is kept, resampling when it is not.
- **Reverse renders a file, not a mode.** The played stretch, with up to 2 s
  beyond either end, is written backwards to `Media/Reversed/` and imported;
  the clip and the aligned link members on the same media are pointed at it in
  one undo step. The pool item records `reversed_from { media, origin_us }`:
  source time `s` plays at `origin_us - s`. Reversing again goes back to the
  original without a render, and a stretch already written is reused.
- **A reversal keeps the clip's own timing**: length, speed curve, keys and
  fades keep their timeline order. What names an instant of the source, an
  anchored marker or a noise sample, moves with it.
- **No schema bump.** Both are additions to the released version. An older
  WeftCut refuses a project holding a curve, naming the unknown time map, and
  ignores `reversed_from`.

## Consequences

- A reversed picture is a second-generation encode (H.264 CRF 12, 4:2:0, 8 or
  10 bit): 4:2:2 and 4:4:4 chroma are reduced, and alpha is not carried.
- Trimming a reversed clip outwards stops 2 s past what it played. Reverse it
  twice to render a wider stretch.
- A project gains files, which travel with it like any other media.
- Thumbnails, waveforms and region bands of a curved clip are drawn at its
  average rate: right at both ends, approximate between them.
- The native playback engine declines a curved clip and the Pixi path plays it.
- Agents author a curve through `retime_layers`; reversing has no tool.
