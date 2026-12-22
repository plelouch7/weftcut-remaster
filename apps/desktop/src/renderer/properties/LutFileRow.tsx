import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { open as openDialog } from "@/bridge/dialog";
import { applyLut, type EffectView, type LayerSummary } from "../ipc";
import { lutLabel } from "../../shared/effects/cube";
import { isLutMissing, subscribeLuts } from "../render/effects/lutStore";

/// The `lut` card's file: its name, and the button that picks another.
export function LutFileRow({ layer, effect, run }: {
  layer: LayerSummary;
  effect: EffectView;
  /// The card's runner: refreshes on success, shows a refusal in the card.
  run: (fn: () => Promise<unknown>) => () => void;
}) {
  const { t } = useTranslation();
  const missing = useSyncExternalStore(subscribeLuts, () => effect.lut !== undefined && isLutMissing(effect.lut));
  const pick = async () => {
    const path = await openDialog({
      title: t("effects.lut.choose"),
      filters: [{ name: t("effects.lut.file_filter"), extensions: ["cube"] }],
    });
    if (typeof path === "string") await applyLut(layer.id, effect.id, path);
  };
  return (
    <>
      {effect.lut && (
        <div className="prop-field prop-effect-param">
          <span className="prop-field-label">{t("effects.lut.file")}</span>
          <div className="prop-field-control prop-lut-name" title={effect.lut} data-testid="lut-file">
            {lutLabel(effect.lut)}
          </div>
        </div>
      )}
      {missing && <p className="settings-error" data-testid="lut-missing">{t("effects.lut.missing", { file: effect.lut })}</p>}
      <div className="prop-effect-add">
        <button type="button" className="effect-add-trigger" data-testid="lut-choose" onClick={run(pick)}>
          {t(effect.lut ? "effects.lut.replace" : "effects.lut.choose")}
        </button>
      </div>
    </>
  );
}
