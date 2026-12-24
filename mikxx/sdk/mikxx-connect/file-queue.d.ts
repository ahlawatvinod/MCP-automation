import type { QueueStorage } from "./index.ts";
/** A MIKXX Connect queue kept in a JSON file, for Node websites. */
export declare function fileQueue(path: string): QueueStorage;
