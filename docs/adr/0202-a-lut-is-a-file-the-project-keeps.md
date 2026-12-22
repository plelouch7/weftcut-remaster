---
status: accepted
---

# A LUT is a file the project keeps

Date: 2026-12-22

## Context

An effect instance holds numbers alone ([ADR 0027](0027-per-layer-effects-pixi-filter-chains.md)):
`params` are animatable scalars. A `.cube` LUT is up to several megabytes of
table chosen from the user's disk, and the project folder has to hold everything
it renders ([ADR 0173](0173-the-project-folder-holds-what-it-renders.md)).

## Decision

- An imported LUT is copied to `LUTs/<name>-<hash>.cube`, the hash being the
  first eight hex digits of its text's SHA-256. The effect stores that file name
  in an optional `lut` field. `LUTs/` is project content, so Save As and a pack
  carry it. The name changes with the content, so every cache may key on it.
- The field is a bare file name, checked when the project loads and again when
  the file is read: it comes from a project someone else may have made.
- `apply_lut` is the one way to set it, for the Effect Panel and an agent alike.
  `add_effect` and `update_effect` keep taking numbers.
- A missing file passes through in preview, with a line in the card, and fails an
  export (`LutUnavailable`), as a missing image does.

## Consequences

- The field is optional and additive, so the project schema version stays. A
  build without it draws the project ungraded and warns about the unknown kind.
- A LUT is not a pool item: it has no duration or picture and is never placed on
  the timeline.
- Removing an effect leaves its file in `LUTs/`, so an undo finds it.

## Alternatives

- **The table inside the project file**: megabytes in every autosave and undo
  snapshot.
- **The path the user picked**: the project breaks when it moves.
- **A pool item**: every media surface would need to exclude it.
