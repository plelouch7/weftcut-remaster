import { soundPartner } from "../../shared/soundPartner";
import { type LayerSummary, type LinkSummary, type TrackSummary } from "../ipc";

/** Resolve the primary Layer from the Project summary supplied to a tool Panel. */
export function findPanelLayer(
  tracks: TrackSummary[],
  layerId: string | null,
): LayerSummary | null {
  if (!layerId) return null;
  for (const track of tracks) {
    const layer = track.layers.find((candidate) => candidate.id === layerId);
    if (layer) return layer;
  }
  return null;
}

/** The Audio Layer a VideoClip plays its sound through, or null. */
export function findLinkedSound(
  tracks: TrackSummary[],
  links: readonly LinkSummary[],
  layer: LayerSummary | null,
): LayerSummary | null {
  if (layer?.params.kind !== "VideoClip") return null;
  const link = links.find((candidate) => candidate.layer_ids.includes(layer.id));
  if (!link) return null;
  const sounds = tracks.flatMap((track) => track.layers).flatMap((candidate) =>
    candidate.params.kind === "Audio" && link.layer_ids.includes(candidate.id)
      ? [{ layer: candidate, media: candidate.params.media_id }]
      : [],
  );
  return soundPartner(layer.params.media_id, sounds, (sound) => sound.media)?.layer ?? null;
}
