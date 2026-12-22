// What the Link / Unlink toggle would do to the current selection.
//
// Lifted out of Timeline because the Quick Actions strip has to render the same
// gate it dispatches: the strip is a Dock Panel, so it cannot read Timeline's
// locals, and `CommandDef.enabled` is evaluated during the strip's own render
// (`quickActions.ts`). Without a gate the button would look live and do
// nothing — the command itself already returns early on an empty target.
//
// One toggle, two directions (Premiere's Ctrl+L): a selection that sits inside
// ONE link unlinks it; two or more layers that belong to no link get linked.
// Anything else — a single unlinked layer, or a selection mixing linked and
// unlinked layers or spanning two links — is disabled, and the state names why
// so the strip's tooltip can say it.
//
// The predicate comes in an imperative and a hook form, for the reason
// `applyTransition.ts`'s `hasTransitionCut` pair does: the command's gate runs
// inside `listCommands()` where there is no React, and a button that renders
// greyed-out needs a SUBSCRIPTION or it never re-evaluates.

import type { LayerSummary, LinkSummary, TrackSummary } from "../ipc";
import { linkOverrideOn } from "../state/linkOverrideStore";
import { useCompositionAnchorStore } from "../state/compositionAnchorStore";
import {
  compositionOrRoot,
  currentOpenComposition,
  useProjectStore,
} from "../state/projectStore";
import {
  currentSelection,
  layerIdsOf,
  useSelectedLayerIds,
} from "../state/selectionStore";

/**
 * Whether an edit fans out across the link right now.
 *
 * ONE predicate for every site that consults link membership — click
 * selection, the drag hook's subject set and every IPC it commits, the blade
 * and `splitAtPlayhead`, the marquee — so "when does a
 * link apply" has exactly one answer. False under the session-wide link
 * override (`linkOverrideStore.ts`) or when the gesture's own `Alt` is held;
 * the two are the same escape at two time scales, which is why neither site
 * re-derives the rule.
 *
 * `e` is optional because the override alone decides for the sites with no
 * gesture (a command run from the palette, the inspector's timing fields).
 */
export function linkFanoutActive(e?: { altKey: boolean }): boolean {
  return !linkOverrideOn() && !(e?.altKey ?? false);
}

/// Stable empty reference. A fresh `[]` per selector call would defeat the
/// reference-equality bail-out the hooks below rely on.
const NO_LINKS: readonly LinkSummary[] = [];

/// `link` / `unlink` are the two live directions; the other two are the
/// disabled reasons, one per tooltip string.
export type LinkToggleState = "link" | "unlink" | "needs_two" | "mixed";

/// The one link every selected layer belongs to, or null. A single member is
/// enough — an `Alt`-click selects one layer out of a link — and so is the
/// whole-link selection a plain click produces.
export function enclosingLink(
  selected: ReadonlySet<string>,
  links: readonly LinkSummary[],
): LinkSummary | null {
  if (selected.size === 0) return null;
  for (const link of links) {
    const members = new Set(link.layer_ids);
    let inside = true;
    for (const id of selected) {
      if (!members.has(id)) {
        inside = false;
        break;
      }
    }
    if (inside) return link;
  }
  return null;
}

export function linkToggleState(
  selected: ReadonlySet<string>,
  links: readonly LinkSummary[],
): LinkToggleState {
  if (enclosingLink(selected, links)) return "unlink";
  const touchesLink = links.some((link) =>
    link.layer_ids.some((id) => selected.has(id)),
  );
  if (touchesLink) return "mixed";
  // `links_create` refuses fewer than two layers.
  return selected.size >= 2 ? "link" : "needs_two";
}

/// The Audio layer drawn on the same lane as a VideoClip and recorded with it,
/// or null when that sound is absent or already on a lane of its own.
///
/// Linked: the same-media member of the clip's link with the closest start.
/// Unlinked: only an unlinked layer with the SAME start — a dissolved pair keeps
/// its lane, and anything looser would pick up a neighbouring clip's sound.
export function laneAudioOf(
  videoId: string,
  tracks: readonly TrackSummary[],
  links: readonly LinkSummary[],
): LayerSummary | null {
  const lane = tracks.find((track) => track.layers.some((l) => l.id === videoId));
  const video = lane?.layers.find((l) => l.id === videoId);
  if (!lane || video?.params.kind !== "VideoClip") return null;
  const mediaId = video.params.media_id;
  const linkOf = (id: string) => links.find((link) => link.layer_ids.includes(id));
  const link = linkOf(videoId);
  const distance = (l: LayerSummary) => Math.abs(l.t_start_us - video.t_start_us);
  const candidates = lane.layers.filter(
    (l) =>
      l.params.kind === "Audio" &&
      l.params.media_id === mediaId &&
      linkOf(l.id) === link &&
      (link !== undefined || distance(l) === 0),
  );
  return candidates.sort((a, b) => distance(a) - distance(b))[0] ?? null;
}

/// The unlinked clip that is the other half of this unlinked VideoClip or Audio
/// layer: same media, opposite kind, overlapping it in time, on any lane. The
/// one closest to sync wins, so a source cut into many pieces pairs each picture
/// with its own sound. Null when the clip is linked already or has no such half.
export function unlinkedCounterpartOf(
  layerId: string,
  tracks: readonly TrackSummary[],
  links: readonly LinkSummary[],
): LayerSummary | null {
  const layers = tracks.flatMap((track) => track.layers);
  const own = layers.find((l) => l.id === layerId);
  if (own?.params.kind !== "VideoClip" && own?.params.kind !== "Audio") return null;
  const linked = new Set(links.flatMap((link) => link.layer_ids));
  if (linked.has(layerId)) return null;
  const { media_id: mediaId, src_in_us: ownSrcIn } = own.params;
  const wanted = own.params.kind === "Audio" ? "VideoClip" : "Audio";
  const ownOrigin = own.t_start_us - ownSrcIn;
  let best: LayerSummary | null = null;
  let bestOffset = Infinity;
  for (const l of layers) {
    if (l.params.kind !== wanted || l.params.media_id !== mediaId || linked.has(l.id)) continue;
    if (l.t_start_us >= own.t_end_us || l.t_end_us <= own.t_start_us) continue;
    const offset = Math.abs(l.t_start_us - l.params.src_in_us - ownOrigin);
    if (offset < bestOffset) {
      best = l;
      bestOffset = offset;
    }
  }
  return best;
}

function currentLinks(): readonly LinkSummary[] {
  return currentOpenComposition()?.links ?? NO_LINKS;
}

/// Imperative form, for `CommandDef.enabled` and the Timeline handler.
export function linkToggleForSelection(): LinkToggleState {
  return linkToggleState(
    layerIdsOf(currentSelection()),
    currentLinks(),
  );
}

export function canToggleLinkSelection(): boolean {
  const state = linkToggleForSelection();
  return state === "link" || state === "unlink";
}

/**
 * Subscription form — two stores, two subscriptions, neither of them a
 * composite selector (`feedback_zustand_composite_selector`).
 *
 * The selection subscription yields the Set's own reference, which is stable
 * between selection changes; the project subscription closes over it and
 * yields a STRING, so an unrelated project mutation re-runs the predicate and
 * then bails out instead of re-rendering. Doing it the other way round — one
 * selector reading both stores — would subscribe to neither properly.
 */
export const useLinkToggleState = (): LinkToggleState => {
  const selected = useSelectedLayerIds();
  const focusedId = useCompositionAnchorStore((s) => s.focusedId);
  return useProjectStore((s) =>
    linkToggleState(selected, compositionOrRoot(s.summary, focusedId)?.links ?? NO_LINKS),
  );
};
