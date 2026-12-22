// The LUTs this realm has read, by their file name in the project's `LUTs/`.
// A name carries its content's hash (src/main/state/lut.ts), so an entry stays
// right across projects. The window reads files on demand; the export Worker
// has no file access and is seeded before its first frame.

import { BufferImageSource } from "pixi.js";
import { parseCube } from "../../../shared/effects/cube";
import type { LutTexture } from "./filters/GradeFilter";

type Entry = { state: "loading" } | { state: "ready"; lut: LutTexture } | { state: "missing"; at: number };

/// How long a file that could not be read is left alone before the next
/// attempt: it may come back while the project stays open.
const RETRY_MS = 5_000;

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let read: ((name: string) => Promise<string | null>) | null = null;

/// How this realm reads a LUT file; null text means there is none to read.
export function setLutReader(reader: (name: string) => Promise<string | null>): void {
  read = reader;
}

/// Told when a LUT finished loading, so a paused preview draws it.
export function subscribeLuts(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function put(name: string, entry: Entry): void {
  entries.set(name, entry);
  for (const fn of listeners) fn();
}

/// Half floats: both backends read them by texel, and 8 bits would band a
/// 10-bit export.
function upload(text: string): LutTexture {
  const { size, data, domainMin, domainMax } = parseCube(text);
  const texels = new Uint16Array(size ** 3 * 4);
  const view = new DataView(texels.buffer) as DataView & { setFloat16(at: number, value: number, little: boolean): void };
  for (let i = 0; i < size ** 3; i++) {
    for (let c = 0; c < 3; c++) view.setFloat16((i * 4 + c) * 2, data[i * 3 + c]!, true);
    view.setFloat16((i * 4 + 3) * 2, 1, true);
  }
  const source = new BufferImageSource({
    resource: texels, width: size * size, height: size,
    format: "rgba16float", alphaMode: "no-premultiply-alpha", scaleMode: "nearest",
  });
  return { source, size, domainMin, domainMax };
}

/// Stores a LUT from its text. Throws `CubeError` on text that is not one.
export function seedLut(name: string, text: string): void {
  if (entries.get(name)?.state !== "ready") put(name, { state: "ready", lut: upload(text) });
}

/// The LUT to draw with, or null while it is not loaded; asking starts the load.
export function lutTexture(name: string): LutTexture | null {
  const entry = entries.get(name);
  if (entry?.state === "ready") return entry.lut;
  if (read && entry?.state !== "loading" && !(entry && performance.now() - entry.at < RETRY_MS)) {
    entries.set(name, { state: "loading" });
    read(name).then((text) => {
      if (text === null) put(name, { state: "missing", at: performance.now() });
      else seedLut(name, text);
    }).catch(() => put(name, { state: "missing", at: performance.now() }));
  }
  return null;
}

export function isLutMissing(name: string): boolean {
  return entries.get(name)?.state === "missing";
}
