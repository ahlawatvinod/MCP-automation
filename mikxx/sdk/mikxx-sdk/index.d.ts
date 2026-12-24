import { type ConnectOptions, type IncomingAction, type SendResult } from "../mikxx-connect/index.ts";
import { type ProgressData } from "./contracts.ts";
import { type SyncState } from "./progress.ts";
export * from "./contracts.ts";
export * from "./modules.ts";
export * from "./progress.ts";
export { verifyAction, memoryQueue, CONNECTOR_VERSION } from "../mikxx-connect/index.ts";
export type { QueueStorage, QueuedRequest, IncomingAction, SendResult } from "../mikxx-connect/index.ts";
export interface StateStorage {
    load(): Promise<SyncState>;
    save(state: SyncState): Promise<void>;
}
export declare function memoryState(): StateStorage;
export type MikxxOptions = ConnectOptions & {
    /** Remembers what was last sent, so later syncs send only changes. */
    state?: StateStorage;
    /** How often a full report is sent even when little changed. Default 24 hours. */
    fullEveryMs?: number;
    siteVersion?: string;
};
export type ActionOutcome = {
    status: "accepted" | "rejected" | "completed" | "failed";
    detail: string;
    evidence?: string;
};
export type ActionHandler = (params: Record<string, string | boolean>, action: IncomingAction) => Promise<ActionOutcome>;
export type SyncResult = {
    heartbeat: SendResult;
    flushed: {
        sent: number;
        remaining: number;
        dropped: number;
    };
    progress: SendResult | {
        ok: true;
        skipped: "unchanged";
    } | {
        ok: false;
        invalid: string[];
    };
    mode: "full" | "incremental" | null;
};
/** Settings from the website's server environment, or which ones are missing. */
export declare function settingsFromEnv(env?: Record<string, string | undefined>): {
    settings: null;
    missing: ("MIKXX_CONNECT_URL" | "MIKXX_PROJECT_ID" | "MIKXX_CONNECT_KEY_ID" | "MIKXX_CONNECT_SECRET")[];
} | {
    settings: {
        baseUrl: string;
        projectId: string;
        keyId: string;
        secret: string;
    };
    missing: string[];
};
export declare function createMikxx(opts: MikxxOptions): {
    connector: {
        heartbeat(info?: {
            siteVersion?: string;
            reportingVersion?: string;
        }): Promise<SendResult>;
        report(category: string, input: import("../mikxx-connect/index.ts").ReportInput): Promise<SendResult>;
        batch(reports: (import("../mikxx-connect/index.ts").ReportInput & {
            category: string;
        })[]): Promise<SendResult>;
        flush(): Promise<{
            sent: number;
            remaining: number;
            dropped: number;
            suspended?: number;
            error?: string;
        }>;
        fetchActions(): Promise<{
            ok: true;
            actions: (IncomingAction & {
                verified: boolean;
            })[];
        } | {
            ok: false;
            error: string;
        }>;
        actionResult(actionId: string, status: "accepted" | "rejected" | "completed" | "failed", detail: string, evidence?: string): Promise<SendResult>;
    };
    heartbeat: () => Promise<SendResult>;
    report: (category: string, input: import("../mikxx-connect/index.ts").ReportInput) => Promise<SendResult>;
    batch: (reports: (import("../mikxx-connect/index.ts").ReportInput & {
        category: string;
    })[]) => Promise<SendResult>;
    flush: () => Promise<{
        sent: number;
        remaining: number;
        dropped: number;
        suspended?: number;
        error?: string;
    }>;
    reportProgress: (current: Omit<ProgressData, "sync" | "sdkVersion">) => Promise<{
        result: SyncResult["progress"];
        mode: SyncResult["mode"];
    }>;
    /** One complete sync: heartbeat, retry the queue, then progress. Never throws. */
    sync(current: Omit<ProgressData, "sync" | "sdkVersion">): Promise<SyncResult>;
    /**
     * Fetches requests from mikxx.com and answers each one. A request runs
     * only if its signature checks out, its type is in `allow` and a handler
     * exists; everything else is refused with the reason.
     */
    runActions(handlers: Record<string, ActionHandler>, allow?: string[]): Promise<{
        ok: false;
        error: string;
        outcomes: never[];
    } | {
        ok: true;
        outcomes: {
            actionId: string;
            type: string;
            outcome: ActionOutcome;
        }[];
        error?: undefined;
    }>;
};
/**
 * Checks a ping mikxx.com sent to this website (only if the Super Admin
 * set a ping URL for the project). The ping carries no instructions: on a
 * valid one, the website calls runActions() to fetch and check requests
 * itself, exactly as it does on its schedule.
 */
export declare function verifyPing(headers: {
    get(name: string): string | null;
}, path: string, body: string, secret: string, now?: Date, maxSkewS?: number): Promise<boolean>;
