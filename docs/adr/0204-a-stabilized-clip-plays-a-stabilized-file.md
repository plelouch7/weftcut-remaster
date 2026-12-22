---
status: accepted
---

# A stabilized clip plays a stabilized file

Date: 2026-12-22

## Context

Steadying a shot needs the camera's path over the whole stretch before the first
picture can be corrected. Neither the preview nor the export decoder looks ahead,
and both would have to agree on the correction to a fraction of a pixel.

## Decision

- **Rendered, like a reversal** ([ADR 0201](0201-speed-varies-along-a-curve-and-a-reversed-clip-plays-a-reversed-file.md)).
  The played stretch, with up to 2 s beyond either end, is written to
  `Media/Stabilized/` by the bundled ffmpeg's `vidstab` filters and imported; the
  clip is pointed at it in one undo step.
- **The pool item records `stabilized_from { media, origin_us, smoothing }`**:
  source time `s` plays at `s - origin_us`. The strength shown for a clip is its
  media's, so undo needs nothing more.
- **Every strength is measured from the original.** Off points the clip back at it
  without a render, and a stretch already written at that strength is reused.
- **The file holds no sound.** A clip's audio is a layer of its own and keeps
  playing the original.
- `origin_us` sits one µs before the first picture and the file holds one picture
  to spare: a frame's time rounded down would otherwise read as the frame before.
- No schema bump: the field is optional, and an older WeftCut plays the file.

## Consequences

- A second-generation encode (H.264 CRF 12, 4:2:0, 8 bit): 10-bit and HDR sources
  lose precision, and alpha is not carried.
- The picture is zoomed by what the shake needs.
- Trimming outwards stops 2 s past what was steadied; choose Off, trim, and
  choose the strength again.

## Alternatives

- **A stored camera path applied by a shader**: no second encode, but the path
  would have to follow every trim, retime and reversal, in both renderers.
