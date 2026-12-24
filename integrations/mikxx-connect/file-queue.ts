import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { QueueStorage, QueuedRequest, StateStorage } from "./index.ts";

/** A MIKXX Connect queue kept in a JSON file, for Node websites. */
export function fileQueue(path: string): QueueStorage {
  return {
    async load() {
      try {
        const items: unknown = JSON.parse(await readFile(path, "utf8"));
        if (!Array.isArray(items) || items.length > 200 || items.some(item => !item || typeof item.path !== 'string' || !item.path.startsWith('/api/v1/') || typeof item.body !== 'string' || typeof item.firstTriedAt !== 'string' || !Number.isSafeInteger(item.attempts) || item.attempts < 1)) throw new Error('Invalid reporting queue; preserve and recover the original file.');
        return items as QueuedRequest[];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
    async save(items) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try { await writeFile(tmp, JSON.stringify(items), { mode: 0o600, flag: 'wx' }); await rename(tmp, path); }
      finally { await unlink(tmp).catch(() => {}); }
    },
  };
}

/** Incremental-sync state (what was last sent) in a small JSON file. */
export function fileState(path: string): StateStorage {
  const read = async (): Promise<Record<string, string>> => {
    try {
      const v: unknown = JSON.parse(await readFile(path, "utf8"));
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  return {
    async get(key) {
      return (await read())[key] ?? null;
    },
    async set(key, value) {
      const next = { ...(await read()), [key]: value };
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try { await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" }); await rename(tmp, path); }
      finally { await unlink(tmp).catch(() => {}); }
    },
  };
}
