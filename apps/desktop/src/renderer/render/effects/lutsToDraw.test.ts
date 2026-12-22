// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ProjectSummary } from "../../ipc";
import { lutsToDraw } from "./lutsToDraw";

const clip = (id: string, s: number, e: number, effects: unknown[], extra = {}) =>
  ({ id, t_start_us: s, t_end_us: e, enabled: true, effects, params: { kind: "Color" }, ...extra });
const lut = (name?: string, enabled = true) => ({ id: "e", kind: "lut", enabled, params: {}, ...(name ? { lut: name } : {}) });
const comp = (id: string, layers: unknown[]) =>
  ({ id, fps_num: 30, fps_den: 1, duration_us: 10, transitions: [], links: [], tracks: [{ id: `t-${id}`, enabled: true, layers }] });

describe("lutsToDraw", () => {
  it("lists what the range draws, Groups and their own effects included, and nothing else", () => {
    const summary = {
      root_id: "root",
      compositions: {
        root: comp("root", [
          clip("a", 0, 5, [lut("one.cube")]),
          clip("b", 0, 5, [lut("one.cube"), lut("off.cube", false), lut()]),
          clip("late", 5, 9, [lut("late.cube")]),
          clip("hidden", 0, 5, [lut("hidden.cube")], { enabled: false }),
          clip("group", 0, 5, [lut("group.cube")], { params: { kind: "CompositionRef", composition_id: "inner", src_in_us: 0, src_out_us: 5, rate: { num: 1, den: 1 } } }),
        ]),
        inner: comp("inner", [clip("c", 0, 5, [lut("inner.cube")])]),
      },
    } as unknown as ProjectSummary;
    const drawn = lutsToDraw(summary, 0, 5);
    expect([...drawn.keys()].sort()).toEqual(["group.cube", "inner.cube", "one.cube"]);
    expect([...drawn.get("one.cube")!]).toEqual(["a", "b"]);
  });
});
