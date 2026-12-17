import { emitEvent } from "../engine/events.ts";
import { checkDecision, isFullyApproved, payloadHash, roleAllows, ruleFor } from "@mikxx/core";
import type { Principal } from "../auth.ts";
import { actorOf } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import type { Deps } from "../deps.ts";
import { conflict, forbidden, notFound } from "../errors.ts";

/**
 * The human approval and decision queue.
 *
 * Flow: a user, workflow or MCP client asks for an action -> request stored with a
 * SHA-256 of its canonical payload -> humans approve/reject (two-person rule where the
 * rule says so, never self-approval, never machine approval) -> once fully approved the
 * registered executor runs, after re-checking the payload hash, exactly once.
 */

export interface ApprovalRow {
  id: string;
  brand_id: string | null;
  category: string;
  action: string;
  title: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  risk: string;
  required_approvals: number;
  status: string;
  requested_by_kind: string;
  requested_by_id: string;
  justification: string | null;
  target_type: string | null;
  target_id: string | null;
  expires_at: Date;
  decided_at: Date | null;
  executed_at: Date | null;
  result: unknown;
  created_at: Date;
}

export interface ExecContext {
  deps: Deps;
  approval: ApprovalRow;
  tx: Tx;
}

/**
 * Executors return what is stored on the request. A key named `_ephemeral` is returned to
 * the deciding user once and never persisted (used for one-time secrets such as API keys).
 */
export type Executor = (payload: Record<string, unknown>, ctx: ExecContext) => Promise<Record<string, unknown>>;

type ExecOutcome = { ok: boolean; result?: Record<string, unknown>; ephemeral?: unknown; error?: string };

const executors = new Map<string, Executor>();

/** Domain modules register what happens when their action is approved. */
export function registerExecutor(action: string, fn: Executor): void {
  executors.set(action, fn);
}

export function hasExecutor(action: string): boolean {
  return executors.has(action);
}

export interface NewApproval {
  brandId: string | null;
  action: string;
  title: string;
  payload: Record<string, unknown>;
  requestedBy: Principal | { kind: "system"; id: string };
  justification?: string;
  targetType?: string;
  targetId?: string;
}

export async function requestApproval(tx: Tx, deps: Deps, a: NewApproval): Promise<ApprovalRow> {
  const rule = ruleFor(a.action);
  const by = "kind" in a.requestedBy && a.requestedBy.kind === "system" ? { kind: "system" as const, id: a.requestedBy.id } : actorOf(a.requestedBy as Principal);
  // One open request per action+target, so a workflow retry cannot pile up duplicates.
  if (a.targetId) {
    const open = await one<{ id: string }>(
      tx,
      `SELECT id FROM approval_requests WHERE action = $1 AND target_id = $2 AND status = 'pending' AND brand_id IS NOT DISTINCT FROM $3`,
      [a.action, a.targetId, a.brandId],
    );
    if (open) throw conflict("An approval request for this action is already pending", { approval_id: open.id });
  }
  const expires = new Date(deps.now().getTime() + rule.ttlHours * 3600_000);
  const row = await one<ApprovalRow>(
    tx,
    `INSERT INTO approval_requests (brand_id, category, action, title, payload, payload_hash, risk, required_approvals,
        requested_by_kind, requested_by_id, justification, target_type, target_id, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [
      a.brandId, rule.category, a.action, a.title, a.payload, payloadHash(a.payload), rule.risk, rule.approvals,
      by.kind, by.id, a.justification ?? null, a.targetType ?? null, a.targetId ?? null, expires,
    ],
  );
  await audit(tx, {
    brandId: a.brandId,
    actorKind: by.kind,
    actorId: by.id,
    action: "approval.requested",
    targetType: "approval_request",
    targetId: row!.id,
    metadata: { action: a.action, risk: rule.risk },
  });
  return row!;
}

export async function getApproval(tx: Tx, id: string): Promise<ApprovalRow> {
  const row = await one<ApprovalRow>(tx, "SELECT * FROM approval_requests WHERE id = $1", [id]);
  if (!row) throw notFound("Approval request");
  return row;
}

export async function listDecisions(tx: Tx, id: string) {
  return many<{ decided_by: string; decision: string; comment: string | null; created_at: Date; as_superadmin: boolean }>(
    tx,
    `SELECT decided_by, decision, comment, created_at, as_superadmin
       FROM approval_decisions WHERE approval_id = $1 ORDER BY created_at`,
    [id],
  );
}

export interface DecideResult {
  approval: ApprovalRow;
  executed: boolean;
  execution?: ExecOutcome;
}

/**
 * Records one human vote. Must run in a context that can see the request (brand or platform).
 * Superadmin status is looked up from users via a definer-free join only in platform context,
 * so the caller passes it from the authenticated principal.
 */
export async function decide(
  tx: Tx,
  deps: Deps,
  id: string,
  user: Extract<Principal, { kind: "user" }>,
  decision: "approve" | "reject",
  comment?: string,
): Promise<DecideResult> {
  const approval = await one<ApprovalRow>(tx, "SELECT * FROM approval_requests WHERE id = $1 FOR UPDATE", [id]);
  if (!approval) throw notFound("Approval request");
  const rule = ruleFor(approval.action);
  const prior = await many<{ decided_by: string; decision: string; as_superadmin: boolean }>(
    tx,
    "SELECT decided_by, decision, as_superadmin FROM approval_decisions WHERE approval_id = $1",
    [id],
  );

  const canApprove =
    approval.brand_id === null
      ? user.isSuperadmin
      : user.isSuperadmin || (user.memberships[approval.brand_id] !== undefined && roleAllows(user.memberships[approval.brand_id]!, "approvals.decide"));

  const verdict = checkDecision({
    requesterKind: approval.requested_by_kind,
    requesterId: approval.requested_by_id,
    deciderId: user.id,
    deciderIsSuperadmin: user.isSuperadmin,
    deciderCanApprove: canApprove,
    priorApproverIds: prior.map((p) => p.decided_by),
    status: approval.status,
    expiresAt: approval.expires_at,
    now: deps.now(),
  });
  if (!verdict.ok) {
    if (verdict.reason === "Request expired") {
      await tx.query("UPDATE approval_requests SET status = 'expired' WHERE id = $1", [id]);
    }
    throw forbidden(verdict.reason);
  }

  await tx.query(
    "INSERT INTO approval_decisions (approval_id, brand_id, decided_by, decision, as_superadmin, comment) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, approval.brand_id, user.id, decision, user.isSuperadmin, comment ?? null],
  );
  await audit(tx, {
    brandId: approval.brand_id,
    actorKind: "user",
    actorId: user.id,
    action: `approval.${decision}`,
    targetType: "approval_request",
    targetId: id,
    metadata: { action: approval.action, comment },
  });

  if (decision === "reject") {
    const updated = await one<ApprovalRow>(tx, "UPDATE approval_requests SET status = 'rejected', decided_at = now() WHERE id = $1 RETURNING *", [id]);
    if (approval.brand_id) await emitEvent(tx, approval.brand_id, "approval.decided", { approval_id: id, action: approval.action, status: "rejected" });
    return { approval: updated!, executed: false };
  }

  // Superadmin participation must come from the deciding principal or earlier superadmin votes.
  const approvers = [...prior.filter((p) => p.decision === "approve").map((p) => p.decided_by), user.id];
  const superApproved = user.isSuperadmin || prior.some((p) => p.decision === "approve" && p.as_superadmin);

  if (!isFullyApproved(rule, approvers, superApproved)) {
    return { approval: (await getApproval(tx, id)), executed: false };
  }

  await tx.query("UPDATE approval_requests SET status = 'approved', decided_at = now() WHERE id = $1", [id]);
  const execution = await execute(tx, deps, id);
  const final = await getApproval(tx, id);
  if (approval.brand_id) await emitEvent(tx, approval.brand_id, "approval.decided", { approval_id: id, action: approval.action, status: final.status });
  return { approval: final, executed: execution.ok, execution };
}

/** Runs the executor for an approved request. Idempotent: a request executes at most once. */
export async function execute(tx: Tx, deps: Deps, id: string): Promise<ExecOutcome> {
  const approval = await getApproval(tx, id);
  if (approval.status !== "approved") throw conflict(`Request is ${approval.status}, not approved`);
  if (payloadHash(approval.payload) !== approval.payload_hash) {
    await tx.query("UPDATE approval_requests SET status = 'failed', result = $2 WHERE id = $1", [id, { error: "payload_tampered" }]);
    return { ok: false, error: "Payload hash mismatch: request was modified after it was created" };
  }
  const fn = executors.get(approval.action);
  if (!fn) {
    // Approved actions without an executor are handed to the caller (e.g. a workflow polls
    // for approval and then proceeds). Mark approved-and-ready, not executed.
    return { ok: true, result: { handoff: true } };
  }
  await tx.query("SAVEPOINT exec");
  try {
    const { _ephemeral, ...result } = await fn(approval.payload, { deps, approval, tx });
    await tx.query("RELEASE SAVEPOINT exec");
    await tx.query("UPDATE approval_requests SET status = 'executed', executed_at = now(), result = $2 WHERE id = $1", [id, result]);
    await audit(tx, { brandId: approval.brand_id, actorKind: "system", action: "approval.executed", targetType: "approval_request", targetId: id, metadata: { action: approval.action } });
    return { ok: true, result, ephemeral: _ephemeral };
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT exec");
    const error = (e as Error).message;
    await tx.query("UPDATE approval_requests SET status = 'failed', result = $2 WHERE id = $1", [id, { error }]);
    await audit(tx, { brandId: approval.brand_id, actorKind: "system", action: "approval.execution_failed", targetType: "approval_request", targetId: id, metadata: { error } });
    return { ok: false, error };
  }
}

/** Machine clients poll this to continue after a human decision. */
export function approvalSummary(a: ApprovalRow) {
  return {
    id: a.id,
    brand_id: a.brand_id,
    action: a.action,
    category: a.category,
    title: a.title,
    risk: a.risk,
    status: a.status,
    required_approvals: a.required_approvals,
    expires_at: a.expires_at,
    result: a.result,
    created_at: a.created_at,
  };
}
