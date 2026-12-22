---
status: accepted
---

# An adjustment clip is a Color layer that filters what is under it

Date: 2026-12-22

## Context

An effect chain belongs to one layer ([ADR 0027](0027-per-layer-effects-pixi-filter-chains.md)).
Grading a whole scene, or blurring one area across several tracks, needs a chain
on the picture they compose together.

## Decision

- A Color layer may carry `adjustment: true`. It draws no colour; its effects
  apply to everything composited under it in its composition, over its span.
- It is born with a transparent fill, so a build that does not know the flag
  shows the picture unchanged. The field is optional and additive: the project
  schema version stays.
- The nodes already staged move into one container and the filters run over it,
  at the target's own precision. A mask or a blend mode mixes the result with the
  untouched picture, so then the nodes are drawn once into a texture, shown as it
  is and again, filtered, over itself.
- `add_color_layer { adjustment }` and `add_layers` kind `adjustment` create it.
  Without a named track it takes the top lane, or a new one above.
- It takes no transition: it has no picture of its own to hand over.

## Consequences

- With a mask or a blend mode the picture under the clip passes through 8 bits,
  as it does inside a transition.
- Inside a Group it reaches the Group's own tracks only.
- The native engine refuses a project with effects, so it never meets one that
  does something.

## Alternatives

- **A new layer kind**: every build before it would refuse the project, and every
  switch on a kind would repeat the Color arm.
- **Effects on a track or a composition**: neither has a span to trim, nor a
  place in the stack.
