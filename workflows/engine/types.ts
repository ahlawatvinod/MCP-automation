/**
 * Types of the built-in Mikxx workflow engine. The engine is pure TypeScript: it has no
 * database and no network of its own. Every side effect goes through an ApiPort that the
 * host (the Mikxx worker) implements against the Mikxx API with an engine principal.
 */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiResponse {
  status: number;
  body: any;
}

export interface ApiPort {
  request(method: HttpMethod, path: string, opts: { query?: Record<string, string>; body?: unknown }): Promise<ApiResponse>;
}

export type RunStatus = "succeeded" | "failed" | "blocked" | "awaiting_approval" | "waiting";
export type ApprovalDecision = "approved" | "rejected" | "expired" | "cancelled" | "executed" | "failed";

export interface RunOptions {
  brandId: string;
  input: Record<string, unknown>;
  /** "manual", "cron", "webhook", "event:<name>" … recorded on the run. */
  trigger: string;
  api: ApiPort;
  now?: () => Date;
  /** Used for waits of 5 s or less and retry backoff. Defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** The workflow_runs row the host created; SW-002 marks it running. */
  runId?: string;
  /** Continue a run that returned awaiting_approval or waiting. */
  resume?: { state: unknown; approval?: { id: string; status: ApprovalDecision; result?: unknown } };
}

export interface RunResult {
  status: RunStatus;
  output?: unknown;
  error?: { code: string; message: string };
  approvalId?: string;
  /** ISO time the host should resume a waiting run. */
  resumeAt?: string;
  /** JSON-serialisable state to pass back as resume.state. */
  state?: unknown;
  runId?: string;
  /** Output of the error-handler sub-workflow after a failure, when it ran. */
  errorReport?: unknown;
}

/** One level of the run's call stack (the workflow and each nested sub-workflow). */
export interface FrameState {
  id: string;
  pc: number;
  input: Record<string, any>;
  config: Record<string, any>;
  vars: Record<string, any>;
  last: any;
  results: Record<string, any>;
  /** Approval id from a 202 answer, consumed by the next gate. */
  pending?: string;
  /** The suspended step is the "then" of a branch at pc. */
  inThen?: boolean;
  /** Why this frame is suspended at pc: a wait, a gate, or a suspended child sub-workflow. */
  resumeKind?: "wait" | "gate" | "child";
  approvalId?: string;
}

export interface RunState {
  v: 1;
  workflowId: string;
  brandId: string;
  runId?: string;
  trigger: string;
  frames: FrameState[];
}
