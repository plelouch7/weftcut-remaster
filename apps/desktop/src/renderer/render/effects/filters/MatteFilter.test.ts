import { expect, it } from "vitest";
import { matteRamp } from "./MatteFilter";

it("always hides sure background and keeps sure subject, and `edge` moves the cut", () => {
  for (const edge of [-100, -30, 0, 30, 100]) for (const softness of [0, 40, 100]) {
    const [from, to] = matteRamp(edge, softness);
    expect(from).toBeGreaterThanOrEqual(0);
    expect(to).toBeLessThanOrEqual(1);
    expect(to).toBeGreaterThan(from);
  }
  expect(matteRamp(50, 20)[0]).toBeLessThan(matteRamp(0, 20)[0]);
  expect(matteRamp(-50, 20)[0]).toBeGreaterThan(matteRamp(0, 20)[0]);
});
