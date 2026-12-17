import { one, type Tx } from "../../db.ts";
import type { SetupActionResult, SetupContext, SetupDirectContext, SetupItemStatus, SetupState } from "../setup.ts";

/**
 * Shared helpers for the setup wizard items. Platform items keep their non-secret state
 * (last test, last sync, last error, permission check) in platform_settings under
 * "setup.<item-id>". platform_settings is readable from every context, so nothing secret
 * may ever be written there: ids, timestamps, error codes and permission names only.
 */
export interface ItemRecord {
  last_test?: { ok: boolean; at: string; detail?: Record<string, unknown> } | null;
  last_sync?: { at: string; [k: string]: unknown } | null;
  last_error?: { code: string; message: string; at: string | null } | null;
  permissions?: { required: string[]; granted: string[]; missing: string[]; expires_at?: string | null; type?: string | null; at: string } | null;
  [k: string]: unknown;
}

export async function readRecord(tx: Tx, itemId: string): Promise<ItemRecord> {
  const row = await one<{ value: ItemRecord }>(tx, "SELECT value FROM platform_settings WHERE key = $1", [`setup.${itemId}`]);
  return row?.value ?? {};
}

/** Shallow-merges into the item's record. Platform context only. */
export async function patchRecord(tx: Tx, itemId: string, patch: ItemRecord, actorId: string | null): Promise<void> {
  await tx.query(
    `INSERT INTO platform_settings (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = platform_settings.value || EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [`setup.${itemId}`, patch, actorId],
  );
}

export async function readSetting<T>(tx: Tx, key: string): Promise<T | null> {
  const row = await one<{ value: T }>(tx, "SELECT value FROM platform_settings WHERE key = $1", [key]);
  return row?.value ?? null;
}

export async function writeSetting(tx: Tx, key: string, value: unknown, actorId: string | null): Promise<void> {
  await tx.query(
    `INSERT INTO platform_settings (key, value, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), actorId],
  );
}

export async function deleteSetting(tx: Tx, key: string): Promise<boolean> {
  const r = await tx.query("DELETE FROM platform_settings WHERE key = $1", [key]);
  return (r.rowCount ?? 0) > 0;
}

/** Removes every occurrence of each secret (6+ chars) from a provider message. */
export function redact(msg: string, secrets: (string | null | undefined)[]): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out.slice(0, 500);
}

/** Error details safe to store and show: provider error kind/code + a redacted message. */
export function errorInfo(e: unknown, secrets: (string | null | undefined)[], at: Date): { code: string; message: string; at: string } {
  const err = e as Error & { kind?: string; graphCode?: number | null; status?: number; code?: string };
  const code = err.kind ? `meta.${err.kind}${err.graphCode ? `.${err.graphCode}` : ""}` : err.status ? `http_${err.status}` : typeof err.code === "string" ? err.code : err.name || "error";
  return { code, message: redact(err.message ?? String(e), secrets), at: at.toISOString() };
}

export const actorId = (ctx: SetupContext | SetupDirectContext): string => ctx.principal.id;

export function result(ok: boolean, state: SetupState, message: string, detail?: Record<string, unknown>, approvalId?: string): SetupActionResult {
  return { ok, state, message, ...(approvalId ? { approval_id: approvalId } : {}), ...(detail ? { detail } : {}) };
}

export const isDone = (s: SetupState): boolean => s === "connected" || s === "verified";

/** Required vs granted permission names. */
export function permissionDiff(required: string[], granted: string[]): { required: string[]; granted: string[]; missing: string[] } {
  const g = new Set(granted);
  return { required, granted: required.filter((p) => g.has(p)), missing: required.filter((p) => !g.has(p)) };
}

/** State after a test: error wins if it is newer than the last success. */
export function testedState(rec: ItemRecord, configured: boolean): SetupState {
  if (!configured) return "not_started";
  if (rec.last_error && (!rec.last_test?.ok || (rec.last_error.at ?? "") >= (rec.last_test?.at ?? ""))) return "error";
  if (rec.last_test?.ok) return "verified";
  return "connected";
}

export function commonStatus(rec: ItemRecord): Pick<SetupItemStatus, "last_test_at" | "last_sync_at" | "error" | "permissions"> {
  return {
    last_test_at: rec.last_test?.at ?? null,
    last_sync_at: rec.last_sync?.at ?? null,
    error: rec.last_error ?? null,
    permissions: rec.permissions ? { required: rec.permissions.required, granted: rec.permissions.granted, missing: rec.permissions.missing } : null,
  };
}
