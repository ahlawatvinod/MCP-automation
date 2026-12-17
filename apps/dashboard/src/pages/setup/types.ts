/** Shapes served by GET /v1/admin/setup and GET /v1/brands/:id/setup (masked values only). */
export type SetupState = "not_started" | "in_progress" | "connected" | "verified" | "pending_approval" | "error" | "blocked";
export type ActionId = "connect" | "configure" | "test" | "refresh" | "permissions" | "disconnect";

export interface SetupField {
  name: string;
  label: string;
  type: "text" | "secret" | "number" | "select" | "textarea" | "email" | "url" | "boolean";
  required?: boolean;
  options?: { value: string; label: string }[];
  value?: string | number | boolean | null;
}
export interface SetupAction {
  id: ActionId;
  label: string;
  needs_approval?: boolean;
  danger?: boolean;
  per_entry?: boolean;
  fields?: SetupField[];
}
export interface SetupError {
  code: string;
  message: string;
  at: string | null;
}
export interface SetupEntry {
  id: string;
  label: string;
  state: SetupState;
  masked?: Record<string, string>;
  last_sync_at?: string | null;
  error?: SetupError | null;
  actions?: ActionId[];
}
export interface SetupItemView {
  id: string;
  scope: "platform" | "brand";
  group: string;
  title: string;
  informational: boolean;
  status: {
    state: SetupState;
    summary: string;
    masked?: Record<string, string>;
    last_sync_at?: string | null;
    last_test_at?: string | null;
    error?: SetupError | null;
    permissions?: { required: string[]; granted: string[]; missing: string[] } | null;
    entries?: SetupEntry[];
  };
  actions: SetupAction[];
}
export interface SetupList {
  items: SetupItemView[];
  progress: { done: number; total: number };
}
export interface ActionResult {
  ok: boolean;
  state: SetupState;
  message: string;
  approval_id?: string;
  approval_required?: boolean;
  detail?: Record<string, unknown>;
}
