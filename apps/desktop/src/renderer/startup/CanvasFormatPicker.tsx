import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { useTranslation } from "react-i18next";

import {
  CANVAS_RATIOS,
  ratioOf,
  videoKindOf,
  withRatio,
  type CanvasSize,
  type VideoKind,
} from "./canvasPresets";

const KINDS: readonly VideoKind[] = ["short", "long"];

/// Short or long video, then the shapes that suit it. Both choices are read off
/// `size`, so the picker never disagrees with the resolution shown beside it.
export function CanvasFormatPicker({
  size,
  disabled,
  onPick,
}: {
  size: CanvasSize;
  disabled: boolean;
  onPick: (size: CanvasSize) => void;
}) {
  const { t } = useTranslation();
  const kind = videoKindOf(size);
  return (
    <div className="canvas-format">
      <RadioGroup
        className="canvas-format-kinds"
        value={kind}
        disabled={disabled}
        aria-label={t("canvas.kind")}
        onValueChange={(next) =>
          onPick(withRatio(size, CANVAS_RATIOS.find((r) => r.kind === next)!))
        }
      >
        {KINDS.map((k) => (
          <Radio.Root key={k} value={k} className="canvas-format-option">
            <span className="canvas-format-title">{t(`canvas.kind_${k}`)}</span>
            <span className="canvas-format-note">{t(`canvas.kind_${k}_note`)}</span>
          </Radio.Root>
        ))}
      </RadioGroup>
      <RadioGroup
        className="canvas-format-ratios"
        value={ratioOf(size)?.id ?? ""}
        disabled={disabled}
        aria-label={t("canvas.format")}
        onValueChange={(next) => onPick(withRatio(size, CANVAS_RATIOS.find((r) => r.id === next)!))}
      >
        {CANVAS_RATIOS.filter((r) => r.kind === kind).map((r) => (
          <Radio.Root key={r.id} value={r.id} className="canvas-format-option">
            <span className="canvas-format-shape-slot" aria-hidden="true">
              <span
                className="canvas-format-shape"
                style={{
                  aspectRatio: `${r.w} / ${r.h}`,
                  [r.w > r.h ? "width" : "height"]: "100%",
                }}
              />
            </span>
            <span className="canvas-format-title">{`${r.w}:${r.h}`}</span>
            <span className="canvas-format-note">{t(`canvas.ratio_note.${r.id}`)}</span>
          </Radio.Root>
        ))}
      </RadioGroup>
    </div>
  );
}
