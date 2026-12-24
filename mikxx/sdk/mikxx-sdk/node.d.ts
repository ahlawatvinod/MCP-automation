import { fileQueue } from "../mikxx-connect/file-queue.ts";
import type { RepositoryState, TestRun } from "./contracts.ts";
import { type MikxxOptions, type StateStorage } from "./index.ts";
import type { ProgressData } from "./contracts.ts";
export { fileQueue };
export declare function fileState(path: string): StateStorage;
/** Branch, commit and whether the working tree has uncommitted changes. Credentials in a remote URL are removed. */
export declare function gitInfo(cwd: string): RepositoryState;
export declare function readJson<T = unknown>(path: string): Promise<T | null>;
/**
 * A test run from a Vitest or Jest JSON report (`--reporter=json`), or null
 * when the file is missing or unreadable. Never invents counts.
 */
export declare function testRunFromJson(path: string, suite: string): Promise<TestRun | null>;
/**
 * Runs one sync from a CLI or cron job: heartbeat, queue retry, progress.
 * Prints one line per step and resolves; it never exits non-zero because
 * mikxx.com is unreachable or the website isn't registered yet.
 */
export declare function runSync(collect: () => Promise<Omit<ProgressData, "sync" | "sdkVersion">>, options: {
    dataDir: string;
    siteVersion?: string;
    env?: Record<string, string | undefined>;
    extra?: Partial<MikxxOptions>;
    dryRun?: boolean;
}): Promise<string[]>;
