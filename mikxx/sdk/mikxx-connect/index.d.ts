export declare const CONNECTOR_VERSION = "1.2.0";
export type ConnectOptions = {
    /** For example https://mikxx.com */
    baseUrl: string;
    projectId: string;
    keyId: string;
    secret: string;
    /** Where failed sends wait. Omit to keep the queue in memory only. */
    queue?: QueueStorage;
    timeoutMs?: number;
    fetch?: typeof fetch;
    now?: () => Date;
};
export interface QueueStorage {
    load(): Promise<QueuedRequest[]>;
    save(items: QueuedRequest[]): Promise<void>;
}
export type QueuedRequest = {
    path: string;
    body: string;
    firstTriedAt: string;
    attempts: number;
};
export type SendResult = {
    ok: true;
    status: number;
    body: Record<string, unknown>;
} | {
    ok: false;
    queued: boolean;
    status: number | null;
    error: string;
};
export type ReportInput = {
    reportId: string;
    generatedAt: string;
    data: Record<string, unknown>;
};
export type IncomingAction = {
    actionId: string;
    projectId: string;
    type: string;
    params: Record<string, string | boolean>;
    expiresAt: string;
    signature: string;
    requestedBy: string;
    authorizedBy: string;
    createdAt: string;
};
export declare function memoryQueue(): QueueStorage;
export declare function createConnector(opts: ConnectOptions): {
    /** Tells mikxx.com the connector is alive. Never queued: a stale heartbeat means nothing. */
    heartbeat(info?: {
        siteVersion?: string;
        reportingVersion?: string;
    }): Promise<SendResult>;
    /** Sends one report. Same reportId twice is safe: mikxx.com stores it once. */
    report(category: string, input: ReportInput): Promise<SendResult>;
    /**
     * Sends up to 25 reports in one signed request. Each is checked and stored
     * on its own (same rules and idempotency as report()); the answer lists
     * every result. Queued as one request if mikxx.com can't be reached.
     */
    batch(reports: (ReportInput & {
        category: string;
    })[]): Promise<SendResult>;
    /** Retries everything waiting in the queue, oldest first. Keeps what still fails. */
    flush(): Promise<{
        sent: number;
        remaining: number;
        dropped: number;
        suspended?: number;
        error?: string;
    }>;
    /** Management requests from mikxx.com, each with `verified` saying whether its signature checks out. */
    fetchActions(): Promise<{
        ok: true;
        actions: (IncomingAction & {
            verified: boolean;
        })[];
    } | {
        ok: false;
        error: string;
    }>;
    /** Reports what the website did with a management request. "completed" needs evidence. */
    actionResult(actionId: string, status: "accepted" | "rejected" | "completed" | "failed", detail: string, evidence?: string): Promise<SendResult>;
};
/** Checks a management request came from mikxx.com unchanged, is for this project and hasn't expired. */
export declare function verifyAction(a: IncomingAction, secret: string, projectId: string, now?: Date): Promise<boolean>;
