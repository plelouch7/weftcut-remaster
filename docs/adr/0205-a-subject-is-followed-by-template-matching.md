---
status: accepted
---

# A subject is followed by template matching, into plain keyframes

Date: 2026-12-22

## Context

A title or a blur that follows something, and a wide shot reframed for a vertical
screen, all need the same thing: where a subject is in every picture.

## Decision

- **The user clicks the subject.** The eyedropper's frozen preview takes the click.
  Finding a subject unasked needs a detection model, which WeftCut does not ship.
- **Tracking is native and writes nothing.** `track_motion` decodes grey pictures
  at most 640 px wide, both ways from the one clicked in, and finds the subject by
  normalised cross-correlation, to a fraction of a pixel. The first look is
  preferred, against drift; a recent one takes over while the first no longer
  matches. Below a likeness it stops and says so.
- **The result is ordinary linear keyframes**, thinned to within half a pixel, on
  the clip's position, a mask's centre, or a reframed video's position. They are
  edited, copied and retimed like any others, and no reader knows they were
  tracked.
- **Reframing** fills the frame, averages the path over half a second either side
  so the frame does not shake with the subject, then keeps the clip's edges out
  of it.

## Consequences

- Position alone: a subject that grows, turns or is hidden is followed only while
  it still looks alike.
- The keyframes do not update when the video under them is moved or retimed.

## Alternatives

- **A learned tracker or detector**: follows through turns and occlusions, at the
  price of a runtime and a model to ship or download.
- **A live link to the tracked data**: another animation source for every reader of
  a track.
