import { describe, it, expect, vi } from "vitest";
import { contentTypeFor } from "./builtinAssets";

// `#shell` cannot load under the unit runner.
vi.mock("#shell", () => ({ app: { isPackaged: false } }));

describe("contentTypeFor", () => {
  it("maps known extensions and defaults to octet-stream", () => {
    expect(contentTypeFor("index.html")).toBe("text/html; charset=utf-8");
    expect(contentTypeFor("assets/x.woff2")).toBe("font/woff2");
    expect(contentTypeFor("a.png")).toBe("image/png");
    expect(contentTypeFor("weird")).toBe("application/octet-stream");
  });
});
