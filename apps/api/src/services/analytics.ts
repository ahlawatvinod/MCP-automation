import { many, one, type Tx } from "../db.ts";

/** Read-only roll-ups. Brand summaries run in brand context; the overview runs in platform context. */

function toMap(rows: { k: string; n: number }[]): Record<string, number> {
  return Object.fromEntries(rows.map((r) => [r.k, Number(r.n)]));
}

export async function brandSummary(tx: Tx, now: Date, days = 30): Promise<Record<string, unknown>> {
  const since = new Date(now.getTime() - days * 86400_000);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  const messagesOut = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM messages WHERE direction = 'outbound' AND created_at >= $1 GROUP BY status", [since]);
  const messagesIn = await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM messages WHERE direction = 'inbound' AND created_at >= $1", [since]);
  const blockedReasons = await many<{ k: string; n: number }>(
    tx,
    "SELECT coalesce(policy_decision->>'code','unknown') AS k, count(*)::int AS n FROM messages WHERE status = 'blocked' AND created_at >= $1 GROUP BY 1",
    [since],
  );
  const consent = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM contact_consent_current WHERE channel = 'whatsapp' AND purpose = 'marketing' GROUP BY status");
  const contacts = await one<{ total: number; opted_out: number }>(tx, "SELECT count(*)::int AS total, count(opted_out_at)::int AS opted_out FROM contacts");
  const leads = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM leads WHERE created_at >= $1 GROUP BY status", [since]);
  const leadSources = await many<{ k: string; n: number }>(tx, "SELECT source AS k, count(*)::int AS n FROM leads WHERE created_at >= $1 GROUP BY source", [since]);
  const campaigns = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM campaigns GROUP BY status");
  const recipients = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM campaign_recipients GROUP BY status");
  const spend = await one<{ spend: number; impressions: number; clicks: number; leads: number }>(
    tx,
    `SELECT coalesce(sum(spend_minor),0)::bigint AS spend, coalesce(sum(impressions),0)::bigint AS impressions,
            coalesce(sum(clicks),0)::bigint AS clicks, coalesce(sum(leads),0)::bigint AS leads
       FROM ad_spend_daily WHERE day >= $1::date`,
    [monthStart],
  );
  const adStatus = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM ad_campaigns GROUP BY status");
  const escalations = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM escalations GROUP BY status");
  const approvals = await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM approval_requests WHERE status = 'pending'");
  const social = await many<{ k: string; n: number }>(tx, "SELECT status AS k, count(*)::int AS n FROM social_posts GROUP BY status");
  return {
    window_days: days,
    messages: {
      total: (messagesIn?.n ?? 0) + messagesOut.reduce((sum, r) => sum + Number(r.n), 0),
      outbound_by_status: toMap(messagesOut),
      inbound: messagesIn?.n ?? 0,
      blocked_by_reason: toMap(blockedReasons),
    },
    consent: { whatsapp_marketing: toMap(consent), contacts: contacts?.total ?? 0, opted_out: contacts?.opted_out ?? 0 },
    leads: { by_status: toMap(leads), by_source: toMap(leadSources) },
    campaigns: { by_status: toMap(campaigns), recipients_by_status: toMap(recipients) },
    social: { by_status: toMap(social) },
    ads: {
      month_start: monthStart,
      spend_minor: Number(spend?.spend ?? 0),
      impressions: Number(spend?.impressions ?? 0),
      clicks: Number(spend?.clicks ?? 0),
      leads: Number(spend?.leads ?? 0),
      campaigns_by_status: toMap(adStatus),
    },
    escalations: { open: 0, assigned: 0, resolved: 0, ...toMap(escalations) },
    approvals_pending: approvals?.n ?? 0,
  };
}

export async function platformOverview(tx: Tx): Promise<Record<string, unknown>> {
  const brands = await many(
    tx,
    `SELECT b.id, b.slug, b.name, b.status,
            (SELECT count(*)::int FROM contacts c WHERE c.brand_id = b.id) AS contacts,
            (SELECT count(*)::int FROM leads l WHERE l.brand_id = b.id) AS leads,
            (SELECT count(*)::int FROM campaigns c WHERE c.brand_id = b.id) AS campaigns,
            (SELECT count(*)::int FROM messages m WHERE m.brand_id = b.id AND m.created_at > now() - interval '30 days') AS messages_30d,
            (SELECT count(*)::int FROM escalations e WHERE e.brand_id = b.id AND e.status <> 'resolved') AS open_escalations,
            (SELECT count(*)::int FROM approval_requests a WHERE a.brand_id = b.id AND a.status = 'pending') AS pending_approvals,
            (SELECT count(*)::int FROM workflow_configs w WHERE w.brand_id = b.id AND w.enabled) AS workflows_enabled,
            (SELECT count(*)::int FROM custom_workflows cw WHERE cw.brand_id = b.id AND cw.status <> 'archived') AS custom_workflows,
            (SELECT count(*)::int FROM custom_workflows cw WHERE cw.brand_id = b.id AND cw.status = 'enabled') AS custom_enabled,
            (SELECT count(*)::int FROM workflow_runs r WHERE r.brand_id = b.id AND r.status IN ('queued','running','waiting','awaiting_approval')) AS runs_active,
            (SELECT count(*)::int FROM workflow_runs r WHERE r.brand_id = b.id AND r.status IN ('failed','blocked') AND r.started_at > now() - interval '24 hours') AS runs_failed_24h,
            (SELECT count(*)::int FROM credentials c WHERE c.brand_id = b.id) AS credentials,
            (SELECT count(*)::int FROM channel_accounts c WHERE c.brand_id = b.id AND c.kind = 'whatsapp_phone') AS whatsapp_numbers,
            (SELECT count(*)::int FROM channel_accounts c WHERE c.brand_id = b.id AND c.kind = 'ad_account') AS ad_accounts
       FROM brands b ORDER BY b.slug`,
  );
  const matrix = await many<{ brand_id: string; provider: string; activation_state: string; status: string; last_test_at: Date | null }>(
    tx,
    "SELECT brand_id, provider, activation_state, status, last_test_at FROM integrations ORDER BY brand_id, provider",
  );
  const integrationMatrix: Record<string, Record<string, { activation_state: string; status: string; last_test_at: Date | null }>> = {};
  for (const m of matrix) (integrationMatrix[m.brand_id] ??= {})[m.provider] = { activation_state: m.activation_state, status: m.status, last_test_at: m.last_test_at };
  const pending = await many(
    tx,
    "SELECT id, brand_id, action, risk, title, required_approvals, created_at, expires_at FROM approval_requests WHERE status = 'pending' ORDER BY created_at LIMIT 100",
  );
  const workflows = await many<{ k: string; n: number }>(tx, "SELECT build_status AS k, count(*)::int AS n FROM workflows GROUP BY build_status");
  const settings = await many<{ key: string; value: unknown }>(tx, "SELECT key, value FROM platform_settings WHERE key IN ('live_mode','outbound_paused')");
  return {
    platform: Object.fromEntries(settings.map((s) => [s.key, s.value])),
    brands,
    integration_matrix: integrationMatrix,
    pending_approvals: pending,
    workflows_by_build_status: toMap(workflows),
  };
}
