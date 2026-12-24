import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
/** A MIKXX Connect queue kept in a JSON file, for Node websites. */
export function fileQueue(path) {
    return {
        async load() {
            try {
                const items = JSON.parse(await readFile(path, "utf8"));
                if (!Array.isArray(items) || items.length > 200 || items.some(item => !item || typeof item.path !== 'string' || !item.path.startsWith('/api/v1/') || typeof item.body !== 'string' || typeof item.firstTriedAt !== 'string' || !Number.isSafeInteger(item.attempts) || item.attempts < 1))
                    throw new Error('Invalid reporting queue; preserve and recover the original file.');
                return items;
            }
            catch (error) {
                if (error.code === 'ENOENT')
                    return [];
                throw error;
            }
        },
        async save(items) {
            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            const tmp = `${path}.${randomUUID()}.tmp`;
            try {
                await writeFile(tmp, JSON.stringify(items), { mode: 0o600, flag: 'wx' });
                await rename(tmp, path);
            }
            finally {
                await unlink(tmp).catch(() => { });
            }
        },
    };
}
