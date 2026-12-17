import { createHash, randomBytes } from "node:crypto";
import { hashPassword } from "@mikxx/core";
import { z } from "zod";
import { audit, many, one, type Tx } from "../../db.ts";
import type { Deps } from "../../deps.ts";
import { badRequest, conflict, notFound, policyDenied } from "../../errors.ts";
import { parse } from "../../http.ts";
import { registerExecutor, requestApproval } from "../approvals.ts";
import { registerSetupItem, type SetupItem, type SetupState } from "../setup.ts";
import { result } from "./common.ts";

/**
 * Second superadmin. Live mode and other critical changes need two superadmins, so the
 * wizard helps add the second one:
 *  - new email, only one superadmin exists: invite directly (the bootstrap; audited). The
 *    account is created disabled; the one-time link (72 h) is shown once to the inviter.
 *  - once two or more exist, any new superadmin (invite or promoting an existing account)
 *    is an approval request (superadmin.grant) that another superadmin decides.
 *  - promoting an EXISTING account while only one superadmin exists is refused: nobody else
 *    could approve it. Invite a new address instead.
 * Only a SHA-256 of the invite token is stored.
 */
const INVITE_TTL_MS = 72 * 3600_000;
const PLACEHOLDER_HASH = "invite$pending"; // never verifies: not a scrypt record

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

function dashboardOrigin(deps: Deps): string {
  const first = deps.config.CORS_ORIGINS.split(",")[0]?.trim();
  return first || deps.config.PUBLIC_BASE_URL;
}

export async function activeSuperadmins(tx: Tx): Promise<number> {
  return (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM users WHERE is_superadmin AND status = 'active'"))?.n ?? 0;
}

/** Platform context. Creates (or reuses a disabled) account and a one-time invite. Returns the plaintext link once. */
export async function createInvite(
  tx: Tx,
  deps: Deps,
  i: { email: string; name: string; existingUserId?: string | null; grantsSuperadmin: boolean; createdBy: string | null; approvalId?: string | null },
): Promise<{ user_id: string; invite_id: string; invite_url: string; expires_at: string }> {
  let userId = i.existingUserId ?? null;
  if (!userId) {
    const u = await one<{ id: string }>(tx, "INSERT INTO users (email, name, password_hash, status) VALUES ($1,$2,$3,'disabled') RETURNING id", [i.email, i.name, PLACEHOLDER_HASH]);
    userId = u!.id;
  }
  await tx.query("UPDATE user_invites SET revoked_at = now() WHERE user_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL", [userId]);
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(deps.now().getTime() + INVITE_TTL_MS);
  const inv = await one<{ id: string }>(
    tx,
    "INSERT INTO user_invites (user_id, token_hash, grants_superadmin, created_by, approval_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
    [userId, hashToken(token), i.grantsSuperadmin, i.createdBy, i.approvalId ?? null, expires],
  );
  await audit(tx, { brandId: null, actorKind: i.createdBy ? "user" : "system", actorId: i.createdBy, action: "user.invited", targetType: "user", targetId: userId, metadata: { grants_superadmin: i.grantsSuperadmin, invite_id: inv!.id, approval_id: i.approvalId ?? null, expires_at: expires.toISOString() } });
  // Token in the URL fragment: it is not sent to servers or written to access logs.
  return { user_id: userId, invite_id: inv!.id, invite_url: `${dashboardOrigin(deps)}/invite#token=${token}`, expires_at: expires.toISOString() };
}

/** Public accept step: sets the password and activates the account. */
export async function acceptInvite(deps: Deps, token: string, password: string, ip: string | null): Promise<{ user_id: string; email: string; is_superadmin: boolean }> {
  if (password.length < 12) throw badRequest("Password must be at least 12 characters");
  const pw = hashPassword(password);
  return deps.db.anonymous(async (tx) => {
    const row = await one<{ accepted_user: string; accepted_email: string; accepted_superadmin: boolean }>(tx, "SELECT * FROM auth_accept_invite($1, $2, $3)", [hashToken(token), pw, deps.now()]);
    if (!row) throw badRequest("Invite link is invalid, used or expired");
    await audit(tx, { brandId: null, actorKind: "user", actorId: row.accepted_user, action: "user.invite_accepted", targetType: "user", targetId: row.accepted_user, metadata: { is_superadmin: row.accepted_superadmin }, ip });
    return { user_id: row.accepted_user, email: row.accepted_email, is_superadmin: row.accepted_superadmin };
  });
}

const Invite = z.object({ email: z.string().trim().email().max(254), name: z.string().trim().min(1).max(120) }).strict();
const GrantPayload = z.object({ mode: z.enum(["invite", "grant"]), email: z.string().email(), name: z.string().optional(), user_id: z.string().uuid().nullable() });

registerExecutor("superadmin.grant", async (payload, { tx, deps, approval }) => {
  if (approval.brand_id !== null) throw new Error("superadmin.grant must be a platform approval");
  const p = GrantPayload.parse(payload);
  if (p.mode === "grant") {
    const r = await tx.query("UPDATE users SET is_superadmin = true WHERE id = $1 AND email = $2 AND status = 'active'", [p.user_id, p.email]);
    if (!r.rowCount) throw new Error("Account no longer active or email changed");
    await audit(tx, { brandId: null, actorKind: "system", action: "user.superadmin_granted", targetType: "user", targetId: p.user_id!, metadata: { approval_id: approval.id } });
    return { granted: true, user_id: p.user_id };
  }
  const existing = await one<{ id: string; status: string; invited: boolean }>(tx, "SELECT id, status, password_hash = $2 AS invited FROM users WHERE email = $1", [p.email, PLACEHOLDER_HASH]);
  if (existing && (existing.status !== "disabled" || !existing.invited)) throw new Error("Email now belongs to another account");
  const inv = await createInvite(tx, deps, { email: p.email, name: p.name ?? p.email, existingUserId: existing?.id ?? p.user_id, grantsSuperadmin: true, createdBy: null, approvalId: approval.id });
  // The link goes to the approver once and is never stored.
  return { invited: true, user_id: inv.user_id, expires_at: inv.expires_at, _ephemeral: { invite_url: inv.invite_url } };
});

const superadminItem: SetupItem = {
  id: "second-superadmin",
  scope: "platform",
  group: "platform",
  title: "Second superadmin",
  order: 70,
  async actions(ctx) {
    const n = await activeSuperadmins(ctx.tx);
    return [
      { id: "connect", label: "Invite", needs_approval: n >= 2, fields: [
        { name: "email", label: "Email", type: "email", required: true },
        { name: "name", label: "Name", type: "text", required: true },
      ] },
      { id: "disconnect", label: "Revoke invite", danger: true, per_entry: true },
    ];
  },
  async status(ctx) {
    const supers = await many<{ id: string; email: string; name: string; last_login_at: Date | null }>(ctx.tx, "SELECT id, email, name, last_login_at FROM users WHERE is_superadmin AND status = 'active' ORDER BY created_at");
    const invites = await many<{ id: string; email: string; expires_at: Date; created_at: Date }>(
      ctx.tx,
      `SELECT i.id, u.email, i.expires_at, i.created_at FROM user_invites i JOIN users u ON u.id = i.user_id
        WHERE i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > $1 ORDER BY i.created_at DESC`,
      [ctx.deps.now()],
    );
    const pending = await one<{ n: number }>(ctx.tx, "SELECT count(*)::int AS n FROM approval_requests WHERE action = 'superadmin.grant' AND status = 'pending'");
    const n = supers.length;
    const state: SetupState = n >= 2 ? "connected" : invites.length ? "in_progress" : pending?.n ? "pending_approval" : "not_started";
    return {
      state,
      summary: n >= 2 ? `${n} active superadmins` : invites.length ? "Invite sent; waiting for acceptance" : "Only one superadmin. Invite a second.",
      masked: { active_superadmins: String(n), open_invites: String(invites.length), pending_approvals: String(pending?.n ?? 0) },
      last_test_at: null,
      last_sync_at: null,
      error: null,
      permissions: null,
      entries: [
        ...supers.map((s) => ({ id: s.id, label: `${s.name} · ${s.email}`, state: "connected" as const, last_sync_at: s.last_login_at ? new Date(s.last_login_at).toISOString() : null })),
        ...invites.map((i) => ({ id: i.id, label: `Invite · ${i.email}`, state: "in_progress" as const, masked: { expires: new Date(i.expires_at).toISOString() }, actions: ["disconnect" as const] })),
      ],
    };
  },
  async run(ctx, action, input, entryId) {
    const user = ctx.principal;
    if (user.kind !== "user") throw badRequest("People only");
    if (action === "disconnect") {
      if (!entryId) throw badRequest("Pick the invite to revoke");
      const r = await ctx.tx.query("UPDATE user_invites SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL", [entryId]);
      if (!r.rowCount) throw notFound("Open invite");
      await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user.id, action: "user.invite_revoked", targetType: "user_invite", targetId: entryId });
      return result(true, "not_started", "Invite revoked");
    }
    if (action !== "connect") throw badRequest(`Unsupported action ${action}`);
    const body = parse(Invite, input);
    const n = await activeSuperadmins(ctx.tx);
    const existing = await one<{ id: string; status: string; is_superadmin: boolean; invited: boolean }>(
      ctx.tx,
      "SELECT id, status, is_superadmin, password_hash = $2 AS invited FROM users WHERE email = $1",
      [body.email, PLACEHOLDER_HASH],
    );
    if (existing?.status === "active" && existing.is_superadmin) throw conflict("Already a superadmin");
    // A deliberately disabled account is not revived through an invite.
    if (existing?.status === "disabled" && !existing.invited) throw conflict("This account is disabled; re-enable it in Admin first");
    const promote = existing?.status === "active";
    if (promote && n < 2) {
      throw policyDenied("needs_second_superadmin", "Only one superadmin exists, so nobody else could approve promoting an existing account. Invite a new email address instead.");
    }
    if (n < 2 && !promote) {
      // Bootstrap: the first superadmin invites the second directly.
      const inv = await createInvite(ctx.tx, ctx.deps, { email: body.email, name: body.name, existingUserId: existing?.id ?? null, grantsSuperadmin: true, createdBy: user.id });
      await audit(ctx.tx, { brandId: null, actorKind: "user", actorId: user.id, action: "superadmin.invite_bootstrap", targetType: "user", targetId: inv.user_id, metadata: { active_superadmins: n } });
      return result(true, "in_progress", "Send this link to the new superadmin now: it is shown once and expires in 72 hours.", {
        invite_url: inv.invite_url,
        expires_at: inv.expires_at,
        shown_once: true,
      });
    }
    const a = await requestApproval(ctx.tx, ctx.deps, {
      brandId: null,
      action: "superadmin.grant",
      title: promote ? `Make ${body.email} a superadmin` : `Invite ${body.email} as superadmin`,
      payload: { mode: promote ? "grant" : "invite", email: body.email, name: body.name, user_id: existing?.id ?? null },
      requestedBy: user,
      targetType: "user",
      targetId: body.email.toLowerCase(),
    });
    return result(true, "pending_approval", "Another superadmin must approve", undefined, a.id);
  },
};

registerSetupItem(superadminItem);
