import type { MarkerSummary } from "../ipc";
import { markersVisible } from "../settings/appSettingsStore";
import { compositionOrRoot, useProjectStore } from "../state/projectStore";

/// The marks a drag or a cut in this composition may snap to: the ones its
/// marker lane paints. Read at the event, like the playhead beside it.
export function snapMarkers(compositionId: string | null): readonly MarkerSummary[] {
  if (!markersVisible()) return [];
  const composition = compositionOrRoot(useProjectStore.getState().summary, compositionId);
  return composition?.markers.filter((m) => !m.hibernating) ?? [];
}
