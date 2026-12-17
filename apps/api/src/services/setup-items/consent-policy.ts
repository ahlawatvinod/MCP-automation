import { z } from "zod";
import { actorOf } from "../../auth.ts";
import { audit, one, platformSetting, type Tx } from "../../db.ts";
import { badRequest, policyDenied } from "../../errors.ts";
import { parse } from "../../http.ts";
import { registerExecutor, requestApproval } from "../approvals.ts";
import { registerSetupItem, type SetupItem, type SetupState } from "../setup.ts";
import { result } from "./common.ts";

/**
 * Per-brand consent policy, stored versioned in brands.settings.consent:
 *   { current: {version, ...policy, set_by, set_at, approval_id}, history: [older versions] }
 * The first save applies directly; every later change is a consent_policy.update approval that
 * another approver/admin of the brand decides. Applying a policy also writes the marketing
 * frequency cap to brands.settings.marketing_per_contact_per_week, which the send policy
 * already reads (it can only lower the platform default). opt_out_keywords are read by the
 * inbound pipeline (services/inbound.ts, settings.consent.current). Writes go through the
 * brand_set_setting() database function (migration 0008), limited to these two keys.
 */
export const ConsentPolicy = z
  .object({
    website_text: z.string().trim().min(10).max(4000),
    lead_form_text: z.string().trim().min(10).max(4000),
    consent_field_key: z.string().trim().regex(/^[A-Za-z0-9_.-]{1,80}$/, "Use the lead form field key"),
    double_opt_in: z.boolean().default(false),
    opt_out_keywords: z.array(z.string().trim().toLowerCase().min(2).max(40)).max(30).default([]),
    marketing_per_contact_per_week: z.number().int().min(0).max(50),
  })
  .strict();
export type ConsentPolicyInput = z.infer<typeof ConsentPolicy>;

interface Version extends ConsentPolicyInput {
  version: number;
  set_by: string;
  set_at: string;
  approval_id: string | null;
}
interface Stored {
  current?: Version;
  history?: Version[];
}

const HISTORY_MAX = 25;

async function readStored(tx: Tx, brandId: string): Promise<Stored> {
  const row = await one<{ consent: Stored | null }>(tx, "SELECT settings->'consent' AS consent FROM brands WHERE id = $1", [brandId]);
  return row?.consent ?? {};
}

async function platformCap(tx: Tx): Promise<number> {
  const d = await platformSetting<{ marketing_per_contact_per_week?: number }>(tx, "default_rate_limits", {});
  return d.marketing_per_contact_per_week ?? 2;
}

async function apply(tx: Tx, brandId: string, policy: ConsentPolicyInput, by: string, approvalId: string | null, at: Date): Promise<Version> {
  const stored = await readStored(tx, brandId);
  const next: Version = { ...policy, version: (stored.current?.version ?? 0) + 1, set_by: by, set_at: at.toISOString(), approval_id: approvalId };
  const history = [...(stored.current ? [stored.current] : []), ...(stored.history ?? [])].slice(0, HISTORY_MAX);
  await tx.query("SELECT brand_set_setting($1, 'consent', $2::jsonb)", [brandId, JSON.stringify({ current: next, history })]);
  await tx.query("SELECT brand_set_setting($1, 'marketing_per_contact_per_week', $2::jsonb)", [brandId, JSON.stringify(policy.marketing_per_contact_per_week)]);
  return next;
}

const UpdatePayload = z.object({ brand_id: z.string().uuid(), base_version: z.number().int().min(1), policy: ConsentPolicy });

registerExecutor("consent_policy.update", async (payload, { tx, deps, approval }) => {
  const p = UpdatePayload.parse(payload);
  if (p.brand_id !== approval.brand_id) throw new Error("Payload brand does not match the approval's brand");
  const stored = await readStored(tx, p.brand_id);
  if ((stored.current?.version ?? 0) !== p.base_version) throw new Error(`Policy changed since the request (now v${stored.current?.version ?? 0})`);
  const v = await apply(tx, p.brand_id, p.policy, `${approval.requested_by_kind}:${approval.requested_by_id}`, approval.id, deps.now());
  await audit(tx, { brandId: p.brand_id, actorKind: "system", action: "consent_policy.updated", targetType: "brand", targetId: p.brand_id, metadata: { version: v.version, approval_id: approval.id } });
  return { version: v.version };
});

const consentItem: SetupItem = {
  id: "consent-policy",
  scope: "brand",
  group: "policy",
  title: "Consent policy",
  order: 170,
  permission: "brand.manage",
  async actions(ctx) {
    const s = await readStored(ctx.tx, ctx.brandId!);
    const c = s.current;
    const cap = await platformCap(ctx.tx);
    return [
      {
        id: "configure",
        label: c ? "Change" : "Set policy",
        needs_approval: Boolean(c),
        fields: [
          { name: "website_text", label: "Website consent text", type: "textarea", required: true, value: c?.website_text ?? null },
          { name: "lead_form_text", label: "Lead form consent text", type: "textarea", required: true, value: c?.lead_form_text ?? null },
          { name: "consent_field_key", label: "Lead form consent field key", type: "text", required: true, value: c?.consent_field_key ?? null },
          { name: "double_opt_in", label: "Double opt-in", type: "boolean", value: c?.double_opt_in ?? false },
          { name: "opt_out_keywords", label: "Extra opt-out keywords (comma separated)", type: "text", value: c?.opt_out_keywords.join(", ") ?? "" },
          { name: "marketing_per_contact_per_week", label: `Marketing per contact per week (max ${cap})`, type: "number", required: true, value: c?.marketing_per_contact_per_week ?? cap },
        ],
      },
    ];
  },
  async status(ctx) {
    const s = await readStored(ctx.tx, ctx.brandId!);
    const pending = await one<{ id: string }>(ctx.tx, "SELECT id FROM approval_requests WHERE action = 'consent_policy.update' AND status = 'pending' LIMIT 1");
    const c = s.current;
    const state: SetupState = c ? (pending ? "pending_approval" : "connected") : "not_started";
    return {
      state,
      summary: c ? `v${c.version} · ${c.double_opt_in ? "double opt-in" : "single opt-in"} · max ${c.marketing_per_contact_per_week}/week${pending ? " · change awaiting approval" : ""}` : "Set the consent wording and rules",
      masked: c
        ? {
            version: String(c.version),
            consent_field_key: c.consent_field_key,
            opt_out_keywords: c.opt_out_keywords.join(", ") || "none",
            set_at: c.set_at,
            previous_versions: String(s.history?.length ?? 0),
          }
        : ({} as Record<string, string>),
      last_sync_at: c?.set_at ?? null,
      last_test_at: null,
      error: null,
      permissions: null,
    };
  },
  async run(ctx, action, input) {
    if (action !== "configure") throw badRequest(`Unsupported action ${action}`);
    const raw = { ...input } as Record<string, unknown>;
    if (typeof raw.opt_out_keywords === "string") raw.opt_out_keywords = raw.opt_out_keywords.split(",").map((s) => s.trim()).filter(Boolean);
    if (typeof raw.marketing_per_contact_per_week === "string") raw.marketing_per_contact_per_week = Number(raw.marketing_per_contact_per_week);
    if (typeof raw.double_opt_in === "string") raw.double_opt_in = raw.double_opt_in === "true";
    const policy = parse(ConsentPolicy, raw);
    const cap = await platformCap(ctx.tx);
    if (policy.marketing_per_contact_per_week > cap) throw policyDenied("over_platform_cap", `The platform allows at most ${cap} marketing messages per contact per week`);
    const brandId = ctx.brandId!;
    const actor = actorOf(ctx.principal);
    const stored = await readStored(ctx.tx, brandId);
    if (!stored.current) {
      const v = await apply(ctx.tx, brandId, policy, `${actor.kind}:${actor.id}`, null, ctx.deps.now());
      await audit(ctx.tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "consent_policy.created", targetType: "brand", targetId: brandId, metadata: { version: v.version } });
      return result(true, "connected", "Policy saved (v1). Later changes need approval.");
    }
    const a = await requestApproval(ctx.tx, ctx.deps, {
      brandId,
      action: "consent_policy.update",
      title: `Change consent policy (v${stored.current.version} → v${stored.current.version + 1})`,
      payload: { brand_id: brandId, base_version: stored.current.version, policy },
      requestedBy: ctx.principal,
      targetType: "brand",
      targetId: `${brandId}:consent_policy`,
    });
    return result(true, "pending_approval", "Change sent for approval", undefined, a.id);
  },
};

registerSetupItem(consentItem);
