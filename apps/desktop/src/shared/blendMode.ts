/** How a layer's colour combines with the picture under it. The order is the
 *  one the picker lists, and each mode's index is its number in the shader
 *  (`render/blend/BlendFilter.ts`). */
export const BLEND_MODES = [
  'Normal', 'Darken', 'Multiply', 'Lighten', 'Screen', 'Add', 'Overlay', 'Difference',
] as const
export type BlendMode = (typeof BLEND_MODES)[number]
