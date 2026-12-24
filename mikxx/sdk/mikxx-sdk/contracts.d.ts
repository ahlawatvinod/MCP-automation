export declare const SDK_VERSION = "2.0.0";
export declare const PROGRESS_SCHEMA_VERSION = 1;
export declare const statuses: readonly ["EMPTY", "UNDER_PROCESS", "COMPLETED", "FINALIZED"];
export type Status = (typeof statuses)[number];
export declare const evidenceKinds: readonly ["test", "audit", "commit", "build", "deployment", "document", "screenshot", "other"];
export type EvidenceKind = (typeof evidenceKinds)[number];
/** A pointer to proof (a test log, an audit file, a commit), never the proof's contents. */
export type Evidence = {
    kind: EvidenceKind;
    ref: string;
    at: string | null;
    note?: string;
};
export type TaskCounts = {
    total: number;
    completed: number;
    pending: number;
};
export type TestCounts = {
    passed: number;
    failed: number;
    skipped: number;
};
export type FeatureProgress = {
    featureId: string;
    label: string;
    status: Status;
    tasks: TaskCounts;
    /** Identifiers of pending tasks, if the website tracks them (at most 200). */
    pendingTaskIds?: string[];
    lastModified: string | null;
    lastChecked: string | null;
    finalizedAt: string | null;
    tests: TestCounts | null;
    evidence: Evidence[];
    blockers: string[];
    nextActions: string[];
};
export type IntegrationState = {
    /** The website has the code for this module wired to MIKXX. */
    installed: boolean;
    /** Data from this module reached MIKXX and was checked end to end. */
    verified: boolean;
    verifiedAt: string | null;
    detail?: string;
};
export type ModuleProgress = {
    /** One of the catalogue IDs in modules.ts, or any new ID: future modules need no SDK change. */
    moduleId: string;
    label?: string;
    enabled: boolean;
    integration: IntegrationState;
    features: FeatureProgress[];
};
export type RepositoryState = {
    url: string | null;
    branch: string | null;
    commit: string | null;
    committedAt: string | null;
    dirty: boolean | null;
};
export type BuildState = {
    status: "passing" | "failing" | "unknown";
    at: string | null;
    detail?: string;
};
export type DeploymentState = {
    status: "live" | "staging" | "not-deployed" | "failed" | "unknown";
    environment: string | null;
    at: string | null;
    version: string | null;
};
export type TestRun = TestCounts & {
    suite: string;
    ranAt: string | null;
    command?: string;
};
export type ErrorSummary = {
    code: string;
    summary: string;
    at: string | null;
    count: number;
};
export type CostEntry = {
    category: string;
    currency: string;
    period: string;
    amount: number | null;
    source: string;
};
export type ProgressData = {
    sdkVersion: string;
    sync: {
        /** full: the complete picture. incremental: only features that changed since the last send. */
        mode: "full" | "incremental";
        sequence: number;
        /** Features that no longer exist (incremental only). */
        removed?: {
            moduleId: string;
            featureId: string;
        }[];
    };
    modules: ModuleProgress[];
    repository: RepositoryState | null;
    build: BuildState | null;
    deployment: DeploymentState | null;
    tests: TestRun[];
    errors: ErrorSummary[];
    costs: CostEntry[];
    usage: Record<string, number | null>;
    kpis: Record<string, number | null>;
};
export declare const ID_PATTERN: RegExp;
/** Why a feature's status doesn't match its own facts, or an empty list. */
export declare function statusProblems(f: Pick<FeatureProgress, "status" | "tasks" | "tests" | "evidence" | "blockers" | "finalizedAt" | "lastChecked" | "lastModified">): string[];
/** Everything wrong with a progress report, or an empty list. */
export declare function validateProgress(data: unknown): string[];
