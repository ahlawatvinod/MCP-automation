import { toE164 } from "@mikxx/core";
import { z } from "zod";
import type { Principal } from "../../auth.ts";
import { actorOf } from "../../auth.ts";
import { audit, many, one, type Tx } from "../../db.ts";
import type { Deps, MetaAssetKind, MetaCredentials } from "../../deps.ts";
import { badRequest, conflict, notFound } from "../../errors.ts";
import { parse } from "../../http.ts";
import { registerExecutor, requestApproval } from "../approvals.ts";
import { channelCredentials, storeCredential, type ChannelKind, type ChannelRow, type Provider } from "../credentials.ts";
import { markConfigured } from "../integrations.ts";
import { maskId, registerSetupItem, type SetupAction, type SetupActionId, type SetupContext, type SetupDirectContext, type SetupItem, type SetupItemStatus, type SetupState } from "../setup.ts";
import { errorInfo, permissionDiff, result } from "./common.ts";

/**
 * Brand Meta assets (WABA, phone numbers, pages, Instagram accounts, ad accounts, lead forms)
 * backed by channel_accounts. Phase 16 rule: the first account of each kind connects directly;
 * connecting an ADDITIONAL account of a kind the brand already has files a channel.connect
 * approval and the channel is inserted only when another person approves (executes once).
 * POST /v1/brands/:brandId/channels follows the same rule through connectOrRequest().
 */
export const KIND_PROVIDER: Record<ChannelKind, Provider> = {
  waba: "whatsapp",
  whatsapp_phone: "whatsapp",
  facebook_page: "meta_app",
  instagram_account: "meta_app",
  lead_form: "meta_app",
  ad_account: "meta_marketing",
};

export const KIND_SCOPES: Record<ChannelKind, string[]> = {
  waba: ["whatsapp_business_management"],
  whatsapp_phone: ["whatsapp_business_messaging", "whatsapp_business_management"],
  facebook_page: ["pages_show_list", "pages_read_engagement", "pages_manage_metadata", "pages_manage_posts", "read_insights"],
  instagram_account: ["instagram_basic", "instagram_manage_insights", "instagram_content_publish", "instagram_manage_comments"],
  ad_account: ["ads_read", "ads_management"],
  lead_form: ["leads_retrieval", "pages_show_list", "pages_manage_metadata"],
};

export interface NewChannel {
  kind: ChannelKind;
  external_id: string;
  display_name?: string | null;
  credential_id?: string | null;
  metadata: Record<string, unknown>;
  test_recipients: string[]; // E.164, already normalised
}

const CHANNEL_COLUMNS = "id, brand_id, kind, external_id, display_name, credential_id, metadata, test_recipients, created_at";

export function normaliseRecipients(list: string[]): string[] {
  return list.map((r) => {
    const e = toE164(r);
    if (!e) throw badRequest(`Test recipient "${r}" is not a valid phone number`);
    return e;
  });
}

async function insertChannel(tx: Tx, brandId: string, c: NewChannel): Promise<Record<string, unknown>> {
  try {
    await tx.query("SAVEPOINT ch");
    const r = await one<Record<string, unknown>>(
      tx,
      `INSERT INTO channel_accounts (brand_id, kind, external_id, display_name, credential_id, metadata, test_recipients)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${CHANNEL_COLUMNS}`,
      [brandId, c.kind, c.external_id, c.display_name ?? null, c.credential_id ?? null, c.metadata, c.test_recipients],
    );
    await tx.query("RELEASE SAVEPOINT ch");
    return r!;
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT ch").catch(() => undefined);
    // The (kind, external_id) pair is globally unique: one Meta asset belongs to one brand.
    if ((e as { code?: string }).code === "23505") throw conflict("This asset is already connected to a brand");
    throw e;
  }
}

/** Brand context. Connects the first account of a kind; files an approval for any additional one. */
export async function connectOrRequest(
  tx: Tx,
  deps: Deps,
  brandId: string,
  p: Principal,
  c: NewChannel,
): Promise<{ channel: Record<string, unknown> } | { approval_id: string }> {
  const actor = actorOf(p);
  if (c.credential_id && !(await one(tx, "SELECT 1 FROM credentials WHERE id = $1", [c.credential_id]))) throw notFound("Credential");
  const existing = (await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM channel_accounts WHERE kind = $1", [c.kind]))?.n ?? 0;
  if (existing === 0) {
    const row = await insertChannel(tx, brandId, c);
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "channel.created", targetType: "channel_account", targetId: String(row.id), metadata: { kind: c.kind, external_id: c.external_id } });
    return { channel: row };
  }
  // Fail early when the asset is already taken (the unique index stays the real guard).
  if (await one(tx, "SELECT 1 FROM channel_accounts WHERE kind = $1 AND external_id = $2", [c.kind, c.external_id])) throw conflict("This asset is already connected to this brand");
  const owner = await one<{ b: string | null }>(tx, "SELECT resolve_channel_brand($1, $2) AS b", [c.kind, c.external_id]);
  if (owner?.b) throw conflict("This asset is already connected to a brand");
  const a = await requestApproval(tx, deps, {
    brandId,
    action: "channel.connect",
    title: `Connect another ${c.kind.replace(/_/g, " ")}: ${c.display_name ?? maskId(c.external_id)}`,
    payload: { brand_id: brandId, kind: c.kind, external_id: c.external_id, display_name: c.display_name ?? null, credential_id: c.credential_id ?? null, metadata: c.metadata, test_recipients: c.test_recipients },
    requestedBy: p,
    targetType: "channel_account",
    targetId: `${c.kind}:${c.external_id}`,
  });
  return { approval_id: a.id };
}

const ExecPayload = z.object({
  brand_id: z.string().uuid(),
  kind: z.enum(["waba", "whatsapp_phone", "facebook_page", "instagram_account", "ad_account", "lead_form"]),
  external_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  display_name: z.string().max(200).nullable(),
  credential_id: z.string().uuid().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  test_recipients: z.array(z.string().regex(/^\+[1-9]\d{6,14}$/)).max(25),
});

registerExecutor("channel.connect", async (payload, { tx, approval }) => {
  const p = ExecPayload.parse(payload);
  if (p.brand_id !== approval.brand_id) throw new Error("Payload brand does not match the approval's brand");
  if (p.credential_id && !(await one(tx, "SELECT 1 FROM credentials WHERE id = $1 AND brand_id = $2", [p.credential_id, p.brand_id]))) throw new Error("Credential was removed");
  const row = await insertChannel(tx, p.brand_id, p);
  await audit(tx, { brandId: p.brand_id, actorKind: "system", action: "channel.created", targetType: "channel_account", targetId: String(row.id), metadata: { kind: p.kind, external_id: p.external_id, approval_id: approval.id, requested_by: approval.requested_by_id } });
  return { channel_id: row.id, kind: p.kind };
});

// --- Setup items -----------------------------------------------------------------------------
interface ChannelMeta {
  last_sync?: { at: string; health: string; fields: Record<string, unknown> } | null;
  last_test?: { ok: boolean; at: string } | null;
  last_error?: { code: string; message: string; at: string | null } | null;
  permissions?: { required: string[]; granted: string[]; missing: string[]; at: string; expires_at?: string | null } | null;
}

const ID_LABEL: Record<ChannelKind, string> = {
  waba: "WABA ID",
  whatsapp_phone: "Phone number ID",
  facebook_page: "Page ID",
  instagram_account: "Instagram account ID",
  ad_account: "Ad account ID (no act_)",
  lead_form: "Lead form ID",
};

/** Fields worth showing from the last sync, per kind. */
const SHOW_FIELDS: Partial<Record<ChannelKind, string[]>> = {
  waba: ["account_review_status", "business_verification_status", "currency", "timezone_id"],
  whatsapp_phone: ["display_phone_number", "verified_name", "quality_rating", "messaging_limit_tier", "name_status", "code_verification_status", "platform_type"],
  facebook_page: ["category", "followers_count", "fan_count", "verification_status"],
  instagram_account: ["username", "followers_count", "media_count"],
  ad_account: ["account_status", "currency", "spend_cap", "amount_spent", "disable_reason", "timezone_name"],
  lead_form: ["status", "leads_count", "locale"],
};

function entryState(m: ChannelMeta): SetupState {
  const errAt = m.last_error?.at ?? "";
  const okAt = [m.last_sync?.at, m.last_test?.ok ? m.last_test.at : undefined].filter(Boolean).sort().pop() ?? "";
  if (m.last_error && errAt >= okAt) return "error";
  if (m.last_sync && m.last_sync.health !== "ok" && m.last_sync.health !== "unknown") return "error";
  if (okAt) return "verified";
  return "connected";
}

const Connect = z
  .object({
    external_id: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
    display_name: z.string().trim().max(200).optional().or(z.literal("").transform(() => undefined)),
    credential_id: z.string().uuid().optional().or(z.literal("").transform(() => undefined)),
    token: z.string().trim().min(20).max(8192).optional().or(z.literal("").transform(() => undefined)),
    environment: z.enum(["sandbox", "live"]).default("sandbox"),
    test_recipients: z.union([z.array(z.string()), z.string()]).optional(),
  })
  .strict();

function credentialLabel(kind: ChannelKind, externalId: string): string {
  return `ch-${kind}-${externalId.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(-12)}`;
}

function channelItem(id: string, kind: ChannelKind, title: string, group: SetupItem["group"], order: number): SetupItem {
  const provider = KIND_PROVIDER[kind];

  async function rows(tx: Tx): Promise<(ChannelRow & { fingerprint: string | null })[]> {
    return many(tx, `SELECT c.*, k.fingerprint FROM channel_accounts c LEFT JOIN credentials k ON k.id = c.credential_id WHERE c.kind = $1 ORDER BY c.created_at`, [kind]);
  }

  async function targets(ctx: SetupDirectContext, entryId: string | undefined, all: boolean) {
    return ctx.deps.db.brand(ctx.brandId!, async (tx) => {
      const list = entryId
        ? await many<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = $1 AND id = $2", [kind, entryId])
        : await many<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = $1 ORDER BY created_at", [kind]);
      if (entryId && !list.length) throw notFound("Channel");
      if (!entryId && list.length > 1 && !all) throw badRequest("Pick which account");
      const out: { ch: ChannelRow; creds: MetaCredentials | null; error: string | null }[] = [];
      for (const ch of list) {
        try {
          out.push({ ch, creds: await channelCredentials(tx, ctx.deps, ctx.brandId!, ch, provider), error: null });
        } catch (e) {
          out.push({ ch, creds: null, error: (e as Error).message });
        }
      }
      return out;
    });
  }

  return {
    id,
    scope: "brand",
    group,
    title,
    order,
    permission: "integrations.manage",
    async actions(ctx: SetupContext): Promise<SetupAction[]> {
      const n = (await rows(ctx.tx)).length;
      const creds = await many<{ id: string; provider: string; label: string; fingerprint: string }>(
        ctx.tx,
        "SELECT id, provider, label, fingerprint FROM credentials WHERE provider = $1 ORDER BY label",
        [provider],
      );
      return [
        {
          id: "connect",
          label: n ? "Connect another" : "Connect",
          needs_approval: n > 0,
          fields: [
            { name: "external_id", label: ID_LABEL[kind], type: "text", required: true },
            { name: "display_name", label: "Name", type: "text" },
            { name: "credential_id", label: "Stored token", type: "select", options: [{ value: "", label: `Brand default (${provider})` }, ...creds.map((c) => ({ value: c.id, label: `${c.label} ${c.fingerprint}` }))] },
            { name: "token", label: "Or paste a token", type: "secret" },
            { name: "environment", label: "Token environment", type: "select", options: [{ value: "sandbox", label: "Sandbox" }, { value: "live", label: "Live" }], value: "sandbox" },
            ...(kind === "whatsapp_phone" ? [{ name: "test_recipients", label: "Test recipients (one per line)", type: "textarea" as const }] : []),
          ],
        },
        { id: "refresh", label: "Refresh all" },
        { id: "test", label: "Test connection", per_entry: true },
        { id: "permissions", label: "Check permissions", per_entry: true },
        { id: "disconnect", label: "Disconnect", danger: true, per_entry: true },
      ];
    },
    async status(ctx): Promise<SetupItemStatus> {
      const list = await rows(ctx.tx);
      const pending = await one<{ n: number }>(
        ctx.tx,
        "SELECT count(*)::int AS n FROM approval_requests WHERE action = 'channel.connect' AND status = 'pending' AND payload->>'kind' = $1",
        [kind],
      );
      const entries = list.map((c) => {
        const m = (c.metadata ?? {}) as ChannelMeta;
        const fields = m.last_sync?.fields ?? {};
        const shown = Object.fromEntries((SHOW_FIELDS[kind] ?? []).filter((k) => fields[k] !== undefined && fields[k] !== null).map((k) => [k, String(fields[k])]));
        return {
          id: c.id,
          label: c.display_name ?? `${ID_LABEL[kind]} ${maskId(c.external_id)}`,
          state: entryState(m),
          masked: {
            id: maskId(c.external_id),
            token: c.fingerprint ?? `brand default (${provider})`,
            ...(kind === "whatsapp_phone" ? { test_recipients: String(c.test_recipients?.length ?? 0) } : {}),
            ...(m.last_sync?.health ? { health: m.last_sync.health } : {}),
            ...shown,
          },
          last_sync_at: m.last_sync?.at ?? null,
          error: m.last_error ?? null,
          actions: ["test", "permissions", "disconnect"] as SetupActionId[],
        };
      });
      const metas = list.map((c) => (c.metadata ?? {}) as ChannelMeta);
      const withPerms = metas.find((m) => m.permissions)?.permissions ?? null;
      let state: SetupState;
      if (!entries.length) state = pending?.n ? "pending_approval" : "not_started";
      else if (entries.some((e) => e.state === "error")) state = "error";
      else if (entries.every((e) => e.state === "verified")) state = "verified";
      else state = "connected";
      const lastSync = metas.map((m) => m.last_sync?.at).filter(Boolean).sort().pop() ?? null;
      const lastTest = metas.map((m) => m.last_test?.at).filter(Boolean).sort().pop() ?? null;
      const lastErr = metas.map((m) => m.last_error).filter(Boolean).sort((a, b) => String(a!.at).localeCompare(String(b!.at))).pop() ?? null;
      return {
        state,
        summary: `${entries.length ? `${entries.length} connected` : "None connected"}${pending?.n ? ` · ${pending.n} awaiting approval` : ""}`,
        masked: {},
        last_sync_at: lastSync,
        last_test_at: lastTest,
        error: state === "error" ? lastErr : null,
        permissions: withPerms ? { required: withPerms.required, granted: withPerms.granted, missing: withPerms.missing } : null,
        entries,
      };
    },
    async run(ctx, action, input, entryId) {
      const brandId = ctx.brandId!;
      if (action === "connect") {
        const body = parse(Connect, input);
        if (body.token && body.credential_id) throw badRequest("Pick a stored token or paste one, not both");
        const rawRecipients = typeof body.test_recipients === "string" ? body.test_recipients.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean) : body.test_recipients ?? [];
        if (rawRecipients.length > 25) throw badRequest("At most 25 test recipients");
        const recipients = normaliseRecipients(rawRecipients);
        let credentialId = body.credential_id ?? null;
        if (body.token) {
          const c = await storeCredential(ctx.tx, ctx.deps, brandId, { provider, label: credentialLabel(kind, body.external_id), secret: body.token, environment: body.environment, actorId: ctx.principal.id });
          await markConfigured(ctx.tx, brandId, provider);
          credentialId = c.id;
        }
        const out = await connectOrRequest(ctx.tx, ctx.deps, brandId, ctx.principal, {
          kind,
          external_id: body.external_id,
          display_name: body.display_name ?? null,
          credential_id: credentialId,
          metadata: {},
          test_recipients: recipients,
        });
        if ("approval_id" in out) return result(true, "pending_approval", "Additional account: sent for approval", undefined, out.approval_id);
        return result(true, "connected", "Connected. Run a test.", { channel_id: out.channel.id });
      }
      if (action === "disconnect") {
        if (!entryId) throw badRequest("Pick which account");
        const actor = actorOf(ctx.principal);
        try {
          await ctx.tx.query("SAVEPOINT del");
          const r = await ctx.tx.query("DELETE FROM channel_accounts WHERE id = $1 AND kind = $2", [entryId, kind]);
          await ctx.tx.query("RELEASE SAVEPOINT del");
          if (!r.rowCount) throw notFound("Channel");
        } catch (e) {
          if ((e as { code?: string }).code === "23503") throw conflict("Channel is used by posts or ad campaigns; archive those first");
          throw e;
        }
        await audit(ctx.tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "channel.deleted", targetType: "channel_account", targetId: entryId });
        return result(true, "not_started", "Disconnected");
      }
      throw badRequest(`Unsupported action ${action}`);
    },
    async runDirect(ctx, action, _input, entryId) {
      if (action !== "test" && action !== "refresh" && action !== "permissions") return undefined;
      const list = await targets(ctx, entryId, action === "refresh");
      if (!list.length) return result(false, "not_started", "Nothing connected");
      const updates: { id: string; patch: ChannelMeta }[] = [];
      for (const t of list) {
        const at = ctx.deps.now();
        const iso = at.toISOString();
        if (!t.creds) {
          updates.push({ id: t.ch.id, patch: { last_error: { code: "credential_missing", message: t.error ?? "No token", at: iso } } });
          continue;
        }
        try {
          if (action === "permissions") {
            const info = await ctx.deps.meta.inspectToken(t.creds);
            const diff = permissionDiff(KIND_SCOPES[kind], info.granted);
            updates.push({ id: t.ch.id, patch: { permissions: { ...diff, at: iso, expires_at: info.expiresAt }, ...(info.valid ? {} : { last_error: { code: "meta.token_invalid", message: "Meta reports the token as invalid", at: iso } }) } });
          } else {
            const info = await ctx.deps.meta.getAssetInfo(t.creds, kind as MetaAssetKind, t.ch.external_id);
            updates.push({
              id: t.ch.id,
              patch: action === "refresh"
                ? { last_sync: { at: iso, health: info.health, fields: info.fields }, last_test: { ok: true, at: iso }, last_error: null }
                : { last_test: { ok: true, at: iso }, last_error: null },
            });
          }
        } catch (e) {
          updates.push({ id: t.ch.id, patch: { last_error: errorInfo(e, [t.creds.accessToken], at), ...(action !== "permissions" ? { last_test: { ok: false, at: iso } } : {}) } });
        }
      }
      await ctx.deps.db.brand(ctx.brandId!, async (tx) => {
        for (const u of updates) await tx.query("UPDATE channel_accounts SET metadata = metadata || $2::jsonb WHERE id = $1", [u.id, JSON.stringify(u.patch)]);
      });
      const failed = updates.filter((u) => u.patch.last_error);
      if (failed.length) return result(false, "error", failed[0]!.patch.last_error!.message, { failed: failed.length, total: updates.length });
      if (action === "permissions") {
        const missing = [...new Set(updates.flatMap((u) => u.patch.permissions?.missing ?? []))];
        return result(true, missing.length ? "connected" : "verified", missing.length ? `Missing: ${missing.join(", ")}` : "All permissions granted", { missing });
      }
      return result(true, "verified", action === "refresh" ? `Synced ${updates.length}` : "Reachable");
    },
  };
}

registerSetupItem(channelItem("whatsapp-account", "waba", "WhatsApp Business Account", "whatsapp", 110));
registerSetupItem(channelItem("whatsapp-phone", "whatsapp_phone", "WhatsApp phone number", "whatsapp", 120));
registerSetupItem(channelItem("facebook-pages", "facebook_page", "Facebook Pages", "social", 130));
registerSetupItem(channelItem("instagram-accounts", "instagram_account", "Instagram professional accounts", "social", 140));
registerSetupItem(channelItem("ad-accounts", "ad_account", "Meta ad accounts", "ads", 150));
registerSetupItem(channelItem("lead-forms", "lead_form", "Lead forms", "ads", 160));
