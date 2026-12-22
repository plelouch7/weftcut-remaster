import type { ProjectSummary } from "../../ipc";
import { forEachLayerInTime, type PlacedLayer } from "../compositionWalk";

/// LUT file name → the layers drawn with it in `[startUs, endUs)` of the root,
/// Group layers' own effects included.
export function lutsToDraw(summary: ProjectSummary, startUs: number, endUs: number): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const visit = ({ layer }: PlacedLayer) => {
    for (const e of layer.effects) {
      if (e.kind !== "lut" || !e.enabled || !e.lut) continue;
      out.set(e.lut, (out.get(e.lut) ?? new Set()).add(layer.id));
    }
  };
  forEachLayerInTime(summary, summary.root_id, startUs, endUs, 0, { leaf: visit, group: visit });
  return out;
}
