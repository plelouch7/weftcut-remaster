// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { isLutMissing, lutTexture, seedLut, setLutReader, subscribeLuts } from "./lutStore";

const CUBE = "LUT_3D_SIZE 2\nDOMAIN_MAX 2 2 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n0.5 -1 2";
const settle = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.restoreAllMocks());

describe("lutStore", () => {
  it("lays the cube out as size² × size half floats, in file order", () => {
    seedLut("seeded.cube", CUBE);
    const lut = lutTexture("seeded.cube")!;
    expect(lut).toMatchObject({ size: 2, domainMin: [0, 0, 0], domainMax: [2, 2, 2] });
    expect([lut.source.width, lut.source.height, lut.source.format]).toEqual([4, 2, "rgba16float"]);
    const texels = lut.source.resource as Uint16Array;
    expect(texels).toHaveLength(8 * 4);
    // 1.0, 0.5, -1 and 2 as IEEE half floats.
    expect([...texels.slice(4, 8)]).toEqual([0x3c00, 0, 0, 0x3c00]);
    expect([...texels.slice(28)]).toEqual([0x3800, 0xbc00, 0x4000, 0x3c00]);
  });

  it("reads a file once, tells subscribers, then serves the same texture", async () => {
    const read = vi.fn(async () => CUBE);
    setLutReader(read);
    const told = vi.fn();
    const stop = subscribeLuts(told);
    expect(lutTexture("lazy.cube")).toBeNull();
    expect(lutTexture("lazy.cube")).toBeNull();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledTimes(1);
    expect(lutTexture("lazy.cube")).toBe(lutTexture("lazy.cube"));
    stop();
  });

  it("reports a file that is gone, and draws it once it is back", async () => {
    let text: string | null = null;
    setLutReader(async () => text);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    lutTexture("gone.cube");
    await settle();
    expect(isLutMissing("gone.cube")).toBe(true);
    text = CUBE;
    lutTexture("gone.cube");
    await settle();
    expect(isLutMissing("gone.cube"), "no retry on every frame").toBe(true);
    now.mockReturnValue(60_000);
    lutTexture("gone.cube");
    await settle();
    expect(isLutMissing("gone.cube")).toBe(false);
    expect(lutTexture("gone.cube")).not.toBeNull();
  });
});
