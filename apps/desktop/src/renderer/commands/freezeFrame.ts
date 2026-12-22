// Freeze frame: hold the picture under the playhead and push what follows, as
// one undo (docs/features.md#freeze-frame). The edit is the actor's
// `freeze_frame`; this module picks the clips.

import { FREEZE_FRAME_US } from "../../shared/freezeFrame";
import { freezeFrameAt } from "../ipc";
import { displayMode } from "../settings/appSettingsStore";
import { focusedPlayheadUs } from "../state/playheadProjection";
import { currentOpenComposition } from "../state/projectStore";
import { currentSelection, layerIdsOf } from "../state/selectionStore";
import { linkFanoutActive } from "../timeline/linkEligibility";
import { resolveSplitTargets } from "./splitAtPlayhead";

/// Targets are Split at playhead's (`resolveSplitTargets`), narrowed to video
/// clips: a title or music over the frozen moment plays on. A selected clip
/// brings its link, so selecting the sound of a video freezes the video.
/// Silent when no video clip is under the playhead, as Split is over a gap.
export async function freezeFrame(): Promise<void> {
  const composition = currentOpenComposition();
  if (!composition) return;
  // Read once, so the targets and the cut agree (`splitAtPlayhead`).
  const atTUs = focusedPlayheadUs();
  const fanout = linkFanoutActive();
  const selected = new Set(layerIdsOf(currentSelection()));
  if (fanout) {
    for (const link of composition.links) {
      if (link.layer_ids.some((id) => selected.has(id))) link.layer_ids.forEach((id) => selected.add(id));
    }
  }
  // Unfanned: the actor cuts each link once, and every video needs its name.
  const video = new Set(
    composition.tracks.flatMap((t) => t.layers).filter((l) => l.params.kind === "VideoClip").map((l) => l.id),
  );
  const layerIds = resolveSplitTargets(composition, atTUs, selected, displayMode() === "AbRoll", false)
    .map((target) => target.layerId)
    .filter((id) => video.has(id));
  if (layerIds.length === 0) return;
  await freezeFrameAt({ layerIds, atTUs, durationUs: FREEZE_FRAME_US, escapeLink: !fanout });
}
