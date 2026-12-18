import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { actorOf, authorize, requireHuman } from "../auth.ts";
import { audit, many, one, type Tx } from "../db.ts";
import { BrandParams, doc, parse } from "../http.ts";
import { CONNECTORS, centerStatus } from "../services/connectors.ts";
import { assertProvider } from "../services/integrations.ts";
import { deliveryUsage, isDirect } from "../services/direct-connectors.ts";
import { webhookSecrets } from "../services/setup-items/meta-secrets.ts";
import { integrationsOf } from "../../../../workflows/engine/custom.ts";
import { ALL_TOOLS } from "../../../mcp/src/tools/index.ts";

const ProviderParams = z.object({ brandId: z.string().uuid(), provider: z.string().regex(/^[a-z_]{2,40}$/) });
const EXPIRY_ALERT_DAYS = 7;

/** Provider → which channel kinds hold its assets and token checks. */
const CHANNEL_KINDS: Record<string, string[]> = {
  whatsapp: ["waba", "whatsapp_phone"],
  meta_graph: ["facebook_page", "instagram_account", "lead_form"],
  meta_marketing: ["ad_account"],
  anthropic: [],
};


async function usageFor(tx: Tx, provider: string): Promise<Record<string, unknown>> {
  if (isDirect(provider)) return deliveryUsage(tx, provider);
  switch (provider) {
    case "whatsapp":
      return (await one(
        tx,
        `SELECT count(*) FILTER (WHERE direction = 'outbound')::int AS outbound_24h, count(*) FILTER (WHERE direction = 'inbound')::int AS inbound_24h,
                count(*) FILTER (WHERE status = 'failed')::int AS failed_24h
           FROM messages WHERE created_at > now() - interval '24 hours'`,
      ))!;
    case "anthropic":
      return (await one(
        tx,
        `SELECT count(*)::int AS calls_24h, coalesce(sum(input_tokens),0)::int AS input_tokens_24h, coalesce(sum(output_tokens),0)::int AS output_tokens_24h
           FROM ai_usage WHERE created_at > now() - interval '24 hours'`,
      ))!;
    default: {
      const r = await one<{ runs_7d: number; failed_7d: number; last_at: Date | null }>(
        tx,
        `SELECT count(*)::int AS runs_7d, count(*) FILTER (WHERE ok = false)::int AS failed_7d, max(started_at) AS last_at
           FROM meta_sync_runs WHERE started_at > now() - interval '7 days'`,
      ).catch(() => null);
      return { sync_runs_7d: r?.runs_7d ?? 0, sync_failed_7d: r?.failed_7d ?? 0, last_sync_at: r?.last_at ?? null };
    }
  }
}

export default async function integrationCenterRoutes(app: FastifyInstance): Promise<void> {
  const { deps } = app;
  const { db } = deps;

  app.register(async (s) => {
    s.addHook("preHandler", app.authenticate);

    s.get("/v1/connectors", { schema: doc("integrations", "Connector registry (implemented and pending)") }, async () => ({ items: CONNECTORS }));

    // The MCP server's tool registry (the same definitions the server registers), for the dashboard.
    s.get("/v1/mcp/tools", { schema: doc("integrations", "MCP tools: name, scope, approvals they can create, input schema") }, async () => ({
      endpoint: deps.config.MCP_PUBLIC_URL,
      count: ALL_TOOLS.length,
      items: ALL_TOOLS.map((t) => ({
        name: t.name,
        title: t.title,
        area: t.area,
        description: t.description,
        scope: t.scope,
        approval_actions: t.approvalActions,
        kind: t.annotations.readOnlyHint ? "read" : t.annotations.openWorldHint ? "outbound" : t.approvalActions.length ? "request" : "write",
        input: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }),
      })),
    }));

    s.get("/v1/brands/:brandId/integration-center", { schema: doc("integrations", "Every connector with genuine status, scopes, token expiry, webhooks, usage and dependent workflows", { params: BrandParams }) }, async (req) => {
      const { brandId } = parse(BrandParams, req.params);
      authorize(req, brandId, "brand.read");
      const secrets = await webhookSecrets(deps);
      const now = deps.now();
      return db.brand(brandId, async (tx) => {
        const rows = new Map((await many<{ provider: string; activation_state: string; status: string; last_test_at: Date | null; last_test_result: Record<string, unknown> | null; live_approval_id: string | null }>(tx, "SELECT * FROM integrations")).map((r) => [r.provider, r]));
        const creds = await many<{ provider: string; label: string; fingerprint: string; environment: string; created_at: Date; rotated_at: Date | null }>(
          tx,
          "SELECT provider, label, fingerprint, environment, created_at, rotated_at FROM credentials ORDER BY created_at",
        );
        const channels = await many<{ id: string; kind: string; external_id: string; display_name: string | null; health: string | null; permissions: Record<string, unknown> | null; checked_at: Date | null; error: unknown }>(
          tx,
          `SELECT c.id, c.kind, c.external_id, c.display_name, h.health, h.permissions, h.checked_at, h.error
             FROM channel_accounts c
             LEFT JOIN LATERAL (SELECT health, permissions, checked_at, error FROM channel_health WHERE channel_account_id = c.id ORDER BY checked_at DESC LIMIT 1) h ON true
            ORDER BY c.kind, c.created_at`,
        );
        const catalog = await many<{ id: string; name: string; integrations: string[]; enabled: boolean }>(
          tx,
          "SELECT w.id, w.name, w.integrations, coalesce(c.enabled,false) AS enabled FROM workflows w LEFT JOIN workflow_configs c ON c.workflow_id = w.id WHERE w.kind = 'workflow' ORDER BY w.id",
        );
        const custom = await many<{ id: string; name: string; status: string; steps: string }>(
          tx,
          `SELECT cw.id, cw.name, cw.status, v.definition->>'steps' AS steps FROM custom_workflows cw
             JOIN custom_workflow_versions v ON v.workflow_id = cw.id AND v.version = cw.current_version WHERE cw.status <> 'archived'`,
        );
        const hooks = await one<{ last_at: Date | null; n24: number; failed24: number }>(
          tx,
          "SELECT max(received_at) AS last_at, count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS n24, count(*) FILTER (WHERE error IS NOT NULL AND received_at > now() - interval '24 hours')::int AS failed24 FROM webhook_events",
        ).catch(() => null);
        const brand = await one<{ settings: Record<string, unknown> }>(tx, "SELECT settings FROM brands WHERE id = $1", [brandId]);

        const items: { status: string; [k: string]: unknown }[] = [];
        for (const c of CONNECTORS) {
          const key = c.integration ?? c.key;
          const row = rows.get(key);
          const credProvider = key === "meta_graph" ? "meta_app" : key;
          const myCreds = creds.filter((x) => x.provider === credProvider);
          const myChannels = channels.filter((x) => (CHANNEL_KINDS[key] ?? []).includes(x.kind));
          const expiries = myChannels.map((x) => (x.permissions?.expires_at as string | null | undefined) ?? null).filter((x): x is string => Boolean(x));
          const cfg = ((row as { config?: Record<string, unknown> } | undefined)?.config ?? {}) as Record<string, unknown>;
          // OAuth connectors record their grant in the integration's config (see connector-oauth.ts).
          if (typeof cfg.token_expires_at === "string") expiries.push(cfg.token_expires_at);
          const tokenExpiresAt = expiries.sort()[0] ?? null;
          const granted = [...new Set([...myChannels.flatMap((x) => ((x.permissions?.granted as string[] | undefined) ?? [])), ...((cfg.granted_scopes as string[] | undefined) ?? [])])];
          const missing = c.implemented ? c.scopes.filter((sc) => granted.length > 0 && !granted.includes(sc)) : [];
          const lastResult = row?.last_test_result ?? null;
          const status = c.implemented
            ? centerStatus({ implemented: true, credentials: myCreds.length, status: row?.status ?? null, activation_state: row?.activation_state ?? null, token_expires_at: tokenExpiresAt, now })
            : "pending";
          const daysLeft = tokenExpiresAt ? Math.floor((new Date(tokenExpiresAt).getTime() - now.getTime()) / 86400000) : null;
          items.push({
            key: c.key,
            name: c.name,
            category: c.category,
            auth: c.auth,
            implemented: c.implemented,
            status,
            raw: c.implemented ? { status: row?.status ?? "not_configured", activation_state: row?.activation_state ?? "disabled", live_approval_id: row?.live_approval_id ?? null } : null,
            mode: c.implemented ? (row?.activation_state ?? "disabled") : null,
            account: c.implemented && c.auth === "oauth2" && cfg.connected_at ? { email: cfg.account ?? null, name: cfg.account_name ?? null, connected_at: cfg.connected_at } : null,
            credentials: myCreds.map((x) => ({ label: x.label, fingerprint: x.fingerprint, environment: x.environment, created_at: x.created_at, rotated_at: x.rotated_at })),
            channels: myChannels.map((x) => ({ id: x.id, kind: x.kind, external_id: x.external_id, display_name: x.display_name, health: x.health, checked_at: x.checked_at })),
            last_test: row?.last_test_at ? { at: row.last_test_at, ok: lastResult?.ok === true, error: lastResult?.ok === true ? null : (lastResult?.error ?? null), message: lastResult?.ok === true ? null : (lastResult?.message ?? null) } : null,
            scopes: { required: c.scopes, granted, missing, checked: granted.length > 0 },
            token: { expires_at: tokenExpiresAt, days_left: daysLeft, alert: daysLeft !== null && daysLeft <= EXPIRY_ALERT_DAYS },
            webhooks: c.webhooks
              ? key === "custom_webhook" || key === "telegram" || key === "razorpay" || key === "stripe"
                ? {
                    callback_url: `${deps.config.PUBLIC_BASE_URL.replace(/\/$/, "")}/hooks/${key === "custom_webhook" ? "custom" : key}/${brandId}`,
                    signature_secret_configured: key === "telegram" ? true : myCreds.some((x) => x.label === (key === "custom_webhook" ? "inbound" : "webhook")),
                    inbound_enabled: (key === "razorpay" || key === "stripe" ? cfg.webhook_enabled : cfg.inbound_enabled) === true,
                  }
                : c.integration && c.integration !== "anthropic" && c.integration !== "meta_marketing"
                ? { callback_url: `${deps.config.PUBLIC_BASE_URL}/webhooks/meta`, verify_token_configured: Boolean(secrets.verifyToken), signature_secret_configured: Boolean(secrets.appSecret), last_event_at: hooks?.last_at ?? null, events_24h: hooks?.n24 ?? 0, failed_24h: hooks?.failed24 ?? 0 }
                : { callback_url: null, note: "Webhooks will be configured when this connector is implemented" }
              : null,
            usage: c.implemented ? await usageFor(tx, key) : null,
            limits: key === "whatsapp" ? { messages_per_second: Number(brand?.settings?.wa_messages_per_second) || null } : null,
            dependent_workflows: [
              ...catalog.filter((w) => w.integrations.includes(key)).map((w) => ({ id: w.id, name: w.name, enabled: w.enabled })),
              ...custom.filter((w) => integrationsOf({ steps: JSON.parse(w.steps) } as never).includes(key)).map((w) => ({ id: w.id, name: w.name, enabled: w.status === "enabled" })),
            ],
            sandbox: c.sandbox,
            docs: c.docs,
            needs: c.needs,
            capabilities: c.capabilities,
          });
        }
        const counts = Object.fromEntries(["not_configured", "pending", "connected", "verified", "expired", "error", "disabled"].map((st) => [st, items.filter((i) => i.status === st).length]));
        return { counts, items };
      });
    });

    // Disconnect: switch off and remove the stored secrets for this provider (Meta assets stay
    // registered so webhooks keep routing to the brand; remove them under Channels).
    s.post("/v1/brands/:brandId/integrations/:provider/disconnect", { schema: doc("integrations", "Switch off and delete stored credentials", { params: ProviderParams }) }, async (req) => {
      const { brandId, provider } = parse(ProviderParams, req.params);
      const p = authorize(req, brandId, "credentials.manage");
      requireHuman(req);
      const prov = assertProvider(provider);
      const a = actorOf(p);
      return db.brand(brandId, async (tx) => {
        const credProvider = prov === "meta_graph" ? "meta_app" : prov;
        const del = await tx.query("DELETE FROM credentials WHERE provider = $1 RETURNING fingerprint", [credProvider]);
        await tx.query(
          `UPDATE integrations SET activation_state = 'disabled', status = 'not_configured', live_approval_id = NULL, updated_at = now() WHERE provider = $1`,
          [prov],
        );
        await audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "integration.disconnected", targetType: "integration", targetId: prov, metadata: { credentials_removed: del.rowCount ?? 0 } });
        return { provider: prov, status: "not_configured", credentials_removed: del.rowCount ?? 0 };
      });
    });

    // Webhook endpoint self-test: the platform's own /webhooks/meta, in process. Proves the
    // verify token handshake, that a correctly signed delivery is accepted and that a forged
    // one is refused. It does not prove Meta can reach the server (that needs Meta's own test).
    s.post("/v1/brands/:brandId/integrations/:provider/webhook-test", { schema: doc("integrations", "Self-test of the webhook endpoint (handshake and signatures)", { params: ProviderParams }) }, async (req) => {
      const { brandId, provider } = parse(ProviderParams, req.params);
      const p = authorize(req, brandId, "integrations.manage");
      const prov = assertProvider(provider);
      const secrets = await webhookSecrets(deps);
      const checks: { name: string; ok: boolean; detail: string }[] = [];
      if (!secrets.verifyToken) checks.push({ name: "verify token configured", ok: false, detail: "Set it in Setup → Meta webhooks" });
      else {
        const challenge = randomBytes(8).toString("hex");
        const r = await app.inject({ method: "GET", url: "/webhooks/meta", query: { "hub.mode": "subscribe", "hub.verify_token": secrets.verifyToken, "hub.challenge": challenge } });
        checks.push({ name: "verification handshake answers the challenge", ok: r.statusCode === 200 && r.body === challenge, detail: String(r.statusCode) });
        const wrong = await app.inject({ method: "GET", url: "/webhooks/meta", query: { "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": challenge } });
        checks.push({ name: "wrong verify token refused", ok: wrong.statusCode === 403, detail: String(wrong.statusCode) });
      }
      if (!secrets.appSecret) checks.push({ name: "app secret configured (signatures)", ok: false, detail: "Set it in Setup → Meta app" });
      else {
        const body = JSON.stringify({ object: prov === "whatsapp" ? "whatsapp_business_account" : "page", entry: [] });
        const sig = `sha256=${createHmac("sha256", secrets.appSecret).update(body).digest("hex")}`;
        const ok = await app.inject({ method: "POST", url: "/webhooks/meta", payload: body, headers: { "content-type": "application/json", "x-hub-signature-256": sig } });
        checks.push({ name: "signed delivery accepted", ok: ok.statusCode === 200, detail: String(ok.statusCode) });
        const bad = await app.inject({ method: "POST", url: "/webhooks/meta", payload: body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${"0".repeat(64)}` } });
        checks.push({ name: "forged signature refused", ok: bad.statusCode === 401, detail: String(bad.statusCode) });
      }
      const a = actorOf(p);
      await db.brand(brandId, (tx) => audit(tx, { brandId, actorKind: a.kind, actorId: a.id, action: "integration.webhook_self_test", targetType: "integration", targetId: prov, metadata: { ok: checks.every((c) => c.ok), checks: checks.map((c) => `${c.name}:${c.ok}`) } }));
      return { provider: prov, scope: "local endpoint self-test (not a delivery from Meta)", ok: checks.every((c) => c.ok), checks };
    });
  });
}
