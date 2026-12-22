/** Every transition kind, in the order the pickers list them; each has its
 *  shader in `renderer/render/transitions/transitionSources.ts` and its serde
 *  twin in `native/src/state/transition.rs`. Audio pairs take Crossfade only. */
export const PLAIN_TRANSITION_KINDS = ['Crossfade', 'DipToBlack', 'DipToWhite', 'Blur', 'Zoom', 'Circle'] as const
/** The kinds that carry a motion direction. */
export const DIRECTIONAL_TRANSITION_KINDS = ['Wipe', 'Slide', 'Push'] as const
export const TRANSITION_KINDS = [...PLAIN_TRANSITION_KINDS, ...DIRECTIONAL_TRANSITION_KINDS] as const
export const TRANSITION_DIRECTIONS = ['left', 'right', 'up', 'down'] as const

export type TransitionDirection = (typeof TRANSITION_DIRECTIONS)[number]
export type PlainTransitionKind = (typeof PLAIN_TRANSITION_KINDS)[number]
export type DirectionalTransitionKind = (typeof DIRECTIONAL_TRANSITION_KINDS)[number]
export type TransitionKindName = PlainTransitionKind | DirectionalTransitionKind
export type TransitionKind =
  | { kind: PlainTransitionKind }
  | { kind: DirectionalTransitionKind; direction: TransitionDirection }

export function takesDirection(kind: TransitionKindName): kind is DirectionalTransitionKind {
  return (DIRECTIONAL_TRANSITION_KINDS as readonly string[]).includes(kind)
}
