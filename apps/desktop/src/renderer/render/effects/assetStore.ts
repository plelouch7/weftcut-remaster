// The files this realm's effects draw with, by their name in the project. A name
// carries its content's hash, so an entry stays right across projects. The
// window reads files on demand; the export Worker has no file access and is
// seeded before its first frame.

type Entry<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "missing"; at: number };

/// How long a file that could not be read is left alone before the next
/// attempt: it may come back while the project stays open.
const RETRY_MS = 5_000;

export interface AssetStore<Raw, T> {
  /// How this realm reads a file; null means there is none to read.
  setReader(reader: (name: string) => Promise<Raw | null>): void;
  /// Told when a file finished loading, so a paused preview draws it.
  subscribe(fn: () => void): () => void;
  /// Stores a file from its content. Throws on content that is not one.
  seed(name: string, raw: Raw): void;
  /// What to draw with, or null while it is not loaded; asking starts the load.
  get(name: string): T | null;
  isMissing(name: string): boolean;
}

export function createAssetStore<Raw, T>(decode: (raw: Raw) => T): AssetStore<Raw, T> {
  const entries = new Map<string, Entry<T>>();
  const listeners = new Set<() => void>();
  let read: ((name: string) => Promise<Raw | null>) | null = null;
  const put = (name: string, entry: Entry<T>) => {
    entries.set(name, entry);
    for (const fn of listeners) fn();
  };
  const seed = (name: string, raw: Raw) => {
    if (entries.get(name)?.state !== "ready") put(name, { state: "ready", value: decode(raw) });
  };
  return {
    setReader(reader) { read = reader; },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    seed,
    get(name) {
      const entry = entries.get(name);
      if (entry?.state === "ready") return entry.value;
      if (read && entry?.state !== "loading" && !(entry && performance.now() - entry.at < RETRY_MS)) {
        const missing = () => put(name, { state: "missing", at: performance.now() });
        entries.set(name, { state: "loading" });
        read(name).then((raw) => (raw === null ? missing() : seed(name, raw))).catch(missing);
      }
      return null;
    },
    isMissing: (name) => entries.get(name)?.state === "missing",
  };
}
