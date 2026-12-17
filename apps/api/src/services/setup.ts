import type { FastifyRequest } from "fastify";
import type { Principal } from "../auth.ts";
import type { Tx } from "../db.ts";
import type { Deps } from "../deps.ts";

/**
 * Setup wizard registry. Each integration area registers its items here (side-effect import
 * from its route module); routes/setup.ts serves them generically and the dashboard renders
 * them from data. An item never returns a secret: `masked` holds fingerprints / masked ids only.
 *
 * Platform items are superadmin-only and run in platform context (db.platform).
 * Brand items run in brand context (db.brand) and need a signed-in person with the item's
 * permission. Actions that change public-facing state or connect additional accounts must
 * create an approval request instead of acting (return { state: "pending_approval" }).
 */
export type SetupScope = "platform" | "brand";
export type SetupState = "not_started" | "in_progress" | "connected" | "verified" | "pending_approval" | "error" | "blocked";
export type SetupActionId = "connect" | "configure" | "test" | "refresh" | "permissions" | "disconnect";

export interface SetupField {
  name: string;
  label: string; // short: shown inside the field (floating label)
  type: "text" | "secret" | "number" | "select" | "textarea" | "email" | "url" | "boolean";
  required?: boolean;
  options?: { value: string; label: string }[];
  /** Current non-secret value to prefill (never a secret). */
  value?: string | number | boolean | null;
}

export interface SetupAction {
  id: SetupActionId;
  label: string;
  /** True when running it only files an approval request. */
  needs_approval?: boolean;
  /** True for destructive actions (dashboard asks for confirmation). */
  danger?: boolean;
  fields?: SetupField[];
  /** Runs on one entry (sent as entryId); the dashboard shows it on the entries that list it. */
  per_entry?: boolean;
}

export interface SetupItemStatus {
  state: SetupState;
  /** One short line for the card. */
  summary: string;
  /** Safe-to-show values: fingerprints, masked ids (e.g. "…4821"), hostnames. Never secrets. */
  masked?: Record<string, string>;
  last_sync_at?: string | null;
  last_test_at?: string | null;
  error?: { code: string; message: string; at: string | null } | null;
  /** Granted vs required permissions, when the item has them. */
  permissions?: { required: string[]; granted: string[]; missing: string[] } | null;
  /** Sub-entries, e.g. each connected Facebook page. */
  entries?: { id: string; label: string; state: SetupState; masked?: Record<string, string>; last_sync_at?: string | null; error?: SetupItemStatus["error"]; actions?: SetupActionId[] }[];
}

export interface SetupActionResult {
  ok: boolean;
  state: SetupState;
  message: string;
  approval_id?: string;
  detail?: Record<string, unknown>;
}

export interface SetupContext {
  tx: Tx;
  deps: Deps;
  principal: Principal;
  req: FastifyRequest;
  /** Set for brand items. */
  brandId: string | null;
}

export interface SetupItem {
  id: string; // kebab-case, unique
  scope: SetupScope;
  group: "meta" | "whatsapp" | "social" | "ads" | "ai" | "claude" | "platform" | "policy";
  title: string;
  order: number; // display order within the wizard
  /** Brand items: permission a person needs (e.g. "integrations.manage"). Platform items: superadmin. */
  permission?: string;
  actions(ctx: SetupContext): Promise<SetupAction[]> | SetupAction[];
  status(ctx: SetupContext): Promise<SetupItemStatus>;
  run(ctx: SetupContext, action: SetupActionId, input: Record<string, unknown>, entryId?: string): Promise<SetupActionResult>;
  /**
   * Optional: actions that make network calls (test/refresh/permissions) should not hold a
   * transaction open. The route calls runDirect first, with no transaction; the item opens
   * its own short ones (ctx.deps.db.platform / db.brand) around the call. Returning undefined
   * falls through to run() inside a transaction. Most items can ignore it.
   */
  runDirect?(ctx: SetupDirectContext, action: SetupActionId, input: Record<string, unknown>, entryId?: string): Promise<SetupActionResult | undefined>;
  /** Shown for information only (e.g. live-safety summary); not counted in progress. */
  informational?: boolean;
}

/** Context for runDirect: everything but the transaction. */
export type SetupDirectContext = Omit<SetupContext, "tx">;

const registry = new Map<string, SetupItem>();

export function registerSetupItem(item: SetupItem): void {
  if (registry.has(item.id)) throw new Error(`Setup item ${item.id} registered twice`);
  registry.set(item.id, item);
}

export function setupItems(scope: SetupScope): SetupItem[] {
  return [...registry.values()].filter((i) => i.scope === scope).sort((a, b) => a.order - b.order);
}

export function setupItem(id: string): SetupItem | undefined {
  return registry.get(id);
}

/** "123456789012" → "…9012". For ids worth hiding partially; use fingerprints for secrets. */
export function maskId(id: string | null | undefined): string {
  if (!id) return "";
  return id.length <= 4 ? "…" + id : "…" + id.slice(-4);
}
