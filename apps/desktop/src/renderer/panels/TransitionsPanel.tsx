// The Transitions panel: the browse-and-apply half of transition
// discoverability (#16). One static card per kind, and per motion direction for
// the directional kinds, because direction is half their effect (CONTEXT.md
// § Transitions).
//
// A card click dispatches through the same `applyTransitionAtPlayhead` kernel
// as the palette command and the strip button — only the (kind, direction)
// pair differs — so the panel can never disagree with them about WHERE a
// transition lands. No drag-to-cut and no animated previews: post-v1.

import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Blend,
  ChevronsDown,
  ChevronsLeft,
  ChevronsRight,
  ChevronsUp,
  Circle,
  Droplets,
  Moon,
  MoveDown,
  MoveLeft,
  MoveRight,
  MoveUp,
  Sun,
  ZoomIn,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import type { TransitionDirection } from "../ipc";
import {
  applyTransitionAtPlayhead,
  useHasTransitionCut,
} from "../timeline/applyTransition";
import {
  DIRECTIONAL_TRANSITION_KINDS,
  PLAIN_TRANSITION_KINDS,
  TRANSITION_DIRECTIONS,
  type DirectionalTransitionKind,
  type PlainTransitionKind,
  type TransitionKindName,
} from "../../shared/transitionKinds";
import { AppIcon } from "@/components/AppIcon";

// Direction glyphs are per KIND: a wipe's boundary sweeps (plain arrow), a
// slide's incoming capture travels (arrow with a tail line), a push moves both
// pictures (double chevron). All depict the
// MOTION direction, matching the glossary and the i18n comments.
const WIPE_ICONS: Record<TransitionDirection, LucideIcon> = {
  left: ArrowLeft,
  right: ArrowRight,
  up: ArrowUp,
  down: ArrowDown,
};
const SLIDE_ICONS: Record<TransitionDirection, LucideIcon> = {
  left: MoveLeft,
  right: MoveRight,
  up: MoveUp,
  down: MoveDown,
};
const PUSH_ICONS: Record<TransitionDirection, LucideIcon> = {
  left: ChevronsLeft,
  right: ChevronsRight,
  up: ChevronsUp,
  down: ChevronsDown,
};

interface TransitionCard {
  kind: TransitionKindName;
  direction?: TransitionDirection;
  icon: LucideIcon;
}

const PLAIN_ICONS: Record<PlainTransitionKind, LucideIcon> = {
  Crossfade: Blend,
  DipToBlack: Moon,
  DipToWhite: Sun,
  Blur: Droplets,
  Zoom: ZoomIn,
  Circle: Circle,
};
const DIRECTIONAL_ICONS: Record<DirectionalTransitionKind, Record<TransitionDirection, LucideIcon>> = {
  Wipe: WIPE_ICONS,
  Slide: SLIDE_ICONS,
  Push: PUSH_ICONS,
};

interface TransitionGroup {
  labelKey: string;
  cards: TransitionCard[];
}

/// The kinds without a direction share a section, one card each; a directional
/// kind has a section of its own with a card per direction.
const GROUPS: readonly TransitionGroup[] = [
  {
    labelKey: "transitions.group_plain",
    cards: PLAIN_TRANSITION_KINDS.map((kind) => ({ kind, icon: PLAIN_ICONS[kind] })),
  },
  ...DIRECTIONAL_TRANSITION_KINDS.map((kind) => ({
    labelKey: `transitions.kind_${kind.toLowerCase()}`,
    cards: TRANSITION_DIRECTIONS.map((direction) => ({
      kind,
      direction,
      icon: DIRECTIONAL_ICONS[kind][direction],
    })),
  })),
];

function cardTestId(card: TransitionCard): string {
  return card.direction
    ? `transition-card-${card.kind.toLowerCase()}-${card.direction}`
    : `transition-card-${card.kind.toLowerCase()}`;
}

export function TransitionsPanel({
  onMutated,
}: {
  onMutated: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const hasCut = useHasTransitionCut();

  // Full "Add wipe · Left" phrasing: a card has no parent row to say "add",
  // unlike the cut context menu's *Add transition ›* rows.
  const cardLabel = (card: TransitionCard): string => {
    const key = `timeline.add_transition_${card.kind.toLowerCase()}`;
    return card.direction === undefined
      ? t(key)
      : t(key, { direction: t(`transitions.direction_${card.direction}`) });
  };

  return (
    <div className="flex flex-col gap-3 p-2" data-testid="transitions-panel">
      {GROUPS.map((group) => (
        <section key={group.labelKey} aria-label={t(group.labelKey)}>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">
            {t(group.labelKey)}
          </h3>
          <div className="grid grid-cols-2 gap-1">
            {group.cards.map((card) => {
              const label = cardLabel(card);
              return (
                <Button
                  key={cardTestId(card)}
                  variant="outline"
                  size="sm"
                  // `disabled:pointer-events-auto` overrides the Button
                  // base's `none`: with no hint line above the cards, the
                  // disabled tooltip is the panel's only explanation of the
                  // precondition, and a pointer-transparent button never
                  // shows its `title`. Native `disabled` still swallows the
                  // click.
                  className="h-auto flex-col gap-1 px-2 py-2 disabled:pointer-events-auto"
                  disabled={!hasCut}
                  data-testid={cardTestId(card)}
                  aria-label={label}
                  // Disabled buttons keep an explanatory tooltip, the
                  // clearRange rule: restating an unusable label reads as
                  // broken.
                  title={hasCut ? label : t("transitions.no_target")}
                  onClick={() =>
                    void applyTransitionAtPlayhead(
                      card.kind,
                      card.direction,
                      onMutated,
                    )
                  }
                >
                  <AppIcon icon={card.icon} size="heading" aria-hidden="true" />
                  <span className="text-xs">
                    {card.direction
                      ? t(`transitions.direction_${card.direction}`)
                      : t(`transitions.kind_${card.kind.toLowerCase()}`)}
                  </span>
                </Button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
