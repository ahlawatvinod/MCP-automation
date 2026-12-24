import { PROGRESS_SCHEMA_VERSION, type Evidence, type FeatureProgress, type ProgressData, type Status, type TaskCounts, type TestCounts } from "./contracts.ts";
export type FeatureInput = {
    featureId: string;
    label: string;
    tasks: {
        total: number;
        completed: number;
    } | TaskCounts;
    pendingTaskIds?: string[];
    lastModified?: string | null;
    lastChecked?: string | null;
    tests?: TestCounts | null;
    evidence?: Evidence[];
    blockers?: string[];
    nextActions?: string[];
    /** The website believes the work is signed off. Honoured only if the evidence supports it. */
    finalizedAt?: string | null;
};
/**
 * A feature with its status worked out from its facts. Asking for FINALIZED
 * without the evidence gives COMPLETED, with the missing proof listed as
 * next actions, so a website can't send an unverified finalization.
 */
export declare function feature(input: FeatureInput): FeatureProgress;
export type ProgressSummary = {
    modules: {
        enabled: number;
        connected: number;
        pending: number;
        installedNotVerified: number;
    };
    features: Record<Status, number> & {
        total: number;
    };
    tasks: TaskCounts;
    tests: TestCounts & {
        runs: number;
    };
    blockers: number;
    lastChecked: string | null;
    lastModified: string | null;
    lastFinalized: string | null;
};
export declare function summarizeProgress(p: Pick<ProgressData, "modules" | "tests">): ProgressSummary;
/** A stable fingerprint of a value: same content, same string, whatever the key order. */
export declare function fingerprint(value: unknown): string;
export type SyncState = {
    sequence: number;
    lastFullAt: string | null;
    hashes: Record<string, string>;
};
export declare const emptySyncState: () => SyncState;
/**
 * What to send this time: everything when a full report is due (first run,
 * or older than fullEveryMs), otherwise only modules and features whose
 * content changed. Returns null when nothing changed. Call commit() after
 * the report is accepted (or queued) to remember what was sent.
 */
export declare function planSync(current: Omit<ProgressData, "sync" | "sdkVersion">, state: SyncState, now: Date, fullEveryMs?: number): {
    data: ProgressData;
    commit: SyncState;
} | null;
export type ReceivedProgress = {
    generatedAt: string;
    receivedAt: string;
    data: ProgressData;
};
/**
 * The current state from a website's progress reports: the newest full
 * report, with every later incremental applied in order. Reports from
 * before `asOf` only, when given (for "yesterday" views).
 */
export declare function foldProgress(reports: ReceivedProgress[], asOf?: Date): (ProgressData & {
    asOf: string;
}) | null;
export { PROGRESS_SCHEMA_VERSION };
