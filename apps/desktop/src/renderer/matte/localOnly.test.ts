import { expect, it, vi } from "vitest";
import { localOnly } from "./localOnly";

it("reaches the app and the media, and nothing on the network", async () => {
  const real = vi.fn(async () => new Response("ok"));
  const fetch = localOnly(real as unknown as typeof globalThis.fetch, ["file:///app/renderer/worker.js", "weftcut-media://localhost/clip.mp4"]);
  await fetch("./model.tflite");
  await fetch("weftcut-media://localhost/clip.mp4", { headers: { Range: "bytes=0-1" } });
  expect(real).toHaveBeenCalledTimes(2);
  await expect(fetch("https://odml.pa.googleapis.com/v1/log", { method: "POST" })).rejects.toThrow(TypeError);
  await expect(fetch(new Request("https://example.com/"))).rejects.toThrow(TypeError);
  expect(real).toHaveBeenCalledTimes(2);
});
