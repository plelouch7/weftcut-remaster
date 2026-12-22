// Mark beats: one marker per musical beat of the clip that plays, in one
// commit. RUNS on the click: the tempo is the detector's to find, so there is
// no parameter to open a surface for. Gated by the pause subject rule
// (`pauseCommands.ts`), since both read the audio that plays.
import { logMutationFailure } from "../errors/tryMutate";
import i18n from "../i18n";
import { logEmit, markBeats } from "../ipc";
import { layerDisplayName } from "../lib/layerName";
import { markersVisible, setAppSettings } from "../settings/appSettingsStore";
import { audioClipTarget } from "../speech/autoCaptionEligibility";

export async function markBeatsSelected(): Promise<void> {
  const layer = audioClipTarget();
  if (!layer) return;
  const clip = layerDisplayName(layer, (key, values) => i18n.t(key, values));
  // One `op_id` pairs the Started row with its terminal one (docs/status-log.md).
  const opId = crypto.randomUUID();
  const row = {
    category: { kind: "Project" },
    source: { kind: "User" },
    op_id: opId,
  } as const;
  void logEmit({
    ...row,
    level: "info",
    message: `Marking beats in ${clip}`,
    i18n_key: "log.mark_beats_started",
    i18n_args: { clip },
    op_state: { state: "Started" },
  });
  try {
    const { markers, bpm } = await markBeats(layer.id);
    if (markers > 0 && !markersVisible()) void setAppSettings({ markers_visible: true });
    void logEmit({
      ...row,
      level: bpm === null ? "warn" : "info",
      message: bpm === null ? `No steady beat found in ${clip}` : `${markers} beat markers added to ${clip} (${bpm} BPM)`,
      i18n_key: bpm === null ? "log.mark_beats_none" : "log.mark_beats_done",
      i18n_args: { clip, markers, bpm },
      op_state: { state: "Ok" },
    });
  } catch (err) {
    logMutationFailure(err, "mark_beats", opId);
  }
}
