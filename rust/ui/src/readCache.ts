import type { Api } from "./types";

const MAX_AGE_MS = 30_000;
const MAX_ENTRIES = 12;

export function createReadCache(api: Api) {
  type Entry = { value: Promise<unknown>; expires: number };
  const entries = new Map<string, Entry>();

  function read<T>(key: string, path: string): Promise<T> {
    const cached = entries.get(key);
    if (cached && cached.expires > performance.now()) return cached.value as Promise<T>;

    const entry: Entry = { value: api<T>(path), expires: Infinity };
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    void entry.value.then(
      () => { entry.expires = performance.now() + MAX_AGE_MS; },
      () => { if (entries.get(key) === entry) entries.delete(key); },
    );
    return entry.value as Promise<T>;
  }

  return { read, forget: (key: string) => entries.delete(key) };
}

export type ReadCache = ReturnType<typeof createReadCache>;
