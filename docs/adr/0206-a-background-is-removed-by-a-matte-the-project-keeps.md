---
status: accepted
---

# A background is removed by a matte the project keeps

Date: 2026-12-22

## Context

Removing a background without a green screen needs a segmentation model: about
20 ms a picture on a CPU, too slow to run beside a playing composite. Preview and
export must also show the same edge
([ADR 0027](0027-per-layer-effects-pixi-filter-chains.md)).

## Decision

- **The model runs once, before drawing.** A Worker decodes the clip's source span
  through the same file the preview decodes, runs MediaPipe's selfie segmenter
  (256 × 256, on the CPU), and answers one `.matte` file: each frame's source time
  and its deflated 8-bit coverage. The `remove_background` effect samples it.
- **The matte is project content**, in `Mattes/`, named by its hash and by its
  effect's optional `matte` field, as a LUT is
  ([ADR 0202](0202-a-lut-is-a-file-the-project-keeps.md)). It names the media it was
  made from: on any other media its times mean nothing, so it is not drawn.
- **Frames are matched by the source time of the picture on screen**, never by the
  playhead, so splits, retimes and late frames keep their own matte.
- **Nothing leaves the computer.** The runtime posts usage metrics to Google and
  offers no switch. The Worker's `fetch` reaches the app and the media alone, and
  the packaged app's CSP refuses the rest.
- **A missing or foreign matte** passes the picture through in preview, with a line
  in the card, and fails an export (`MatteUnavailable`).

## Consequences

- People only, with edges no finer than the model's 256 pixels. Another model can
  replace it without touching the format, which carries its own size.
- The installer grows by about 14 MB.
- Analysing again leaves the earlier file in `Mattes/`, so an undo finds it.
- MediaPipe needs WebGL, which the host process has not, so the analysis has no MCP
  tool.
- The field is optional and additive, so the project schema version stays.

## Alternatives

- **Segmenting while drawing**: drops frames in preview, and an export lane whose
  frames never become canvas pixels would need a readback for each.
- **Writing a video with alpha**, as reversing writes a file: no decode route
  carries alpha, and every edge tweak would encode again.
- **Painting the background green and keying it**: loses whatever the person wears
  in that colour, and chroma subsampling eats the edge.
