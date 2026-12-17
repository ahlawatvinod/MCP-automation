import { audit, many, one, type Tx } from "../db.ts";
import type { Deps, MetaAdInsightRow, MetaAssetInfo, MetaCredentials, MetaInsightPoint, MetaTokenInfo } from "../deps.ts";
import { emitEvent } from "../engine/events.ts";
import { HttpError } from "../errors.ts";
import { GraphApiError } from "../integrations/meta/gateway.ts";
import { getCaps } from "./ads.ts";
import { channelCredentials, getIntegration, type ChannelKind, type ChannelRow, type IntegrationProvider, type Provider } from "./credentials.ts";
import { readPlatformSecret } from "./platform-secrets.ts";

/**
 * Read-only Meta sync: daily ad spend, account health + token permissions, Page/IG insights.
 * Pattern per run: claim a meta_sync_runs row, read credentials in one short brand
 * transaction, call Meta outside any transaction, write results in a second one.
 * Nothing here writes to Meta, pauses campaigns or changes budgets: a cap breach opens an
 * urgent inbox item and emits ad.spend_updated; pausing stays a person's (or an enabled
 * workflow's) decision.
 */
export type SyncKind = "ad_spend" | "health" | "insights";
export const SYNC_KINDS: SyncKind[] = ["ad_spend", "health", "insights"];

export interface SyncActor {
  kind: "user" | "system";
  id: string;
}
export interface SyncOptions {
  actor?: SyncActor;
  trigger?: "manual" | "schedule";
  /** Brand-local day of a scheduled run (idempotency key). */
  localDay?: string;
  since?: string;
  until?: string;
}
export interface SyncError {
  code: string;
  message: string;
  at: string;
  channel_id?: string;
  retryable?: boolean;
}
export interface SyncResult {
  kind: SyncKind;
  run_id: string | null;
  ok: boolean;
  skipped: string | null;
  counts: Record<string, number>;
  errors: SyncError[];
  retryable: boolean;
}

/** What each connected asset kind needs from Meta for the read-only features. */
export const CHANNEL_SPEC: Record<ChannelKind, { integration: IntegrationProvider; fallback: Provider; required: string[] }> = {
  waba: { integration: "whatsapp", fallback: "whatsapp", required: ["whatsapp_business_management"] },
  whatsapp_phone: { integration: "whatsapp", fallback: "whatsapp", required: ["whatsapp_business_messaging", "whatsapp_business_management"] },
  facebook_page: { integration: "meta_graph", fallback: "meta_app", required: ["pages_read_engagement", "read_insights", "pages_manage_metadata"] },
  instagram_account: { integration: "meta_graph", fallback: "meta_app", required: ["instagram_basic", "instagram_manage_insights", "instagram_manage_comments"] },
  ad_account: { integration: "meta_marketing", fallback: "meta_marketing", required: ["ads_read"] },
  lead_form: { integration: "meta_graph", fallback: "meta_app", required: ["leads_retrieval", "pages_manage_metadata"] },
};

/**
 * Default daily metrics. Meta retired several Page metrics (page_impressions*, page_fans...)
 * in late 2025 and IG `impressions` in v22; these are the replacements we expect to work with
 * period=day. Unverified until a real sync runs; override per brand in
 * brands.settings.meta_insights = { page_metrics: [...], instagram_metrics: [...] }.
 */
export const DEFAULT_PAGE_METRICS = ["page_post_engagements", "page_daily_follows_unique", "page_media_view"];
export const DEFAULT_INSTAGRAM_METRICS = ["reach", "follower_count"];

export const SCHEDULE_LOCAL_MINUTES = 2 * 60 + 30; // 02:30 brand time
const INSIGHT_DAYS = 3;
const HEALTH_RETENTION_DAYS = 90;

// Dates --------------------------------------------------------------------------------------
export function localParts(at: Date, timeZone: string): { day: string; minutes: number } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  } catch {
    return localParts(at, "UTC");
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Errors ---------------------------------------------------------------------------------------
function redact(msg: string, secrets: string[]): string {
  let out = msg;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out.slice(0, 500);
}

function toSyncError(e: unknown, at: Date, secrets: string[], channelId?: string): SyncError {
  if (e instanceof GraphApiError) {
    return { code: `graph_${e.kind}${e.graphCode !== null ? `_${e.graphCode}` : ""}`, message: redact(e.message, secrets), at: at.toISOString(), retryable: e.retryable, ...(channelId ? { channel_id: channelId } : {}) };
  }
  if (e instanceof HttpError) return { code: e.code, message: redact(e.message, secrets), at: at.toISOString(), retryable: false, ...(channelId ? { channel_id: channelId } : {}) };
  return { code: "error", message: redact((e as Error)?.message ?? String(e), secrets), at: at.toISOString(), retryable: true, ...(channelId ? { channel_id: channelId } : {}) };
}

// Runs -------------------------------------------------------------------------------------------
/** Starts a run. Scheduled runs claim (brand, kind, local day) once; returns null when already done or running. */
async function claimRun(deps: Deps, brandId: string, kind: SyncKind, o: SyncOptions): Promise<string | null> {
  const now = deps.now();
  return deps.db.brand(brandId, async (tx) => {
    if (o.trigger === "schedule") {
      const r = await one<{ id: string }>(
        tx,
        `INSERT INTO meta_sync_runs (brand_id, kind, trigger, local_day, started_at) VALUES ($1,$2,'schedule',$3,$4)
         ON CONFLICT (brand_id, kind, local_day) WHERE trigger = 'schedule'
         DO UPDATE SET started_at = EXCLUDED.started_at, finished_at = NULL, ok = NULL, skipped = NULL, error = NULL, counts = '{}'
           WHERE meta_sync_runs.ok = false OR (meta_sync_runs.finished_at IS NULL AND meta_sync_runs.started_at < $4::timestamptz - interval '30 minutes')
         RETURNING id`,
        [brandId, kind, o.localDay, now],
      );
      return r?.id ?? null;
    }
    const r = await one<{ id: string }>(tx, "INSERT INTO meta_sync_runs (brand_id, kind, trigger, started_at) VALUES ($1,$2,'manual',$3) RETURNING id", [brandId, kind, now]);
    return r!.id;
  });
}

async function finishRun(tx: Tx, deps: Deps, runId: string, r: Pick<SyncResult, "ok" | "skipped" | "counts" | "errors">): Promise<void> {
  await tx.query("UPDATE meta_sync_runs SET finished_at = $2, ok = $3, skipped = $4, counts = $5, error = $6 WHERE id = $1", [
    runId,
    deps.now(),
    r.ok,
    r.skipped,
    r.counts,
    r.errors.length ? { errors: r.errors.slice(0, 20) } : null,
  ]);
}

async function skip(deps: Deps, brandId: string, kind: SyncKind, runId: string, reason: string, actor: SyncActor): Promise<SyncResult> {
  const result: SyncResult = { kind, run_id: runId, ok: true, skipped: reason, counts: {}, errors: [], retryable: false };
  await deps.db.brand(brandId, async (tx) => {
    await finishRun(tx, deps, runId, result);
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: `meta.sync_skipped`, targetType: "meta_sync_run", targetId: runId, metadata: { kind, reason } });
  });
  return result;
}

interface Target {
  channel: ChannelRow;
  creds: MetaCredentials;
}

/** Credentials for the channels of the given kinds; missing credentials are reported, not thrown. */
async function targetsFor(tx: Tx, deps: Deps, brandId: string, kinds: ChannelKind[]): Promise<{ targets: Target[]; channels: number; disabled: number; noCredential: string[] }> {
  const channels = await many<ChannelRow>(tx, "SELECT * FROM channel_accounts WHERE kind = ANY($1) ORDER BY created_at", [kinds]);
  const states = new Map<IntegrationProvider, string>();
  const targets: Target[] = [];
  const noCredential: string[] = [];
  let disabled = 0;
  for (const ch of channels) {
    const spec = CHANNEL_SPEC[ch.kind];
    if (!states.has(spec.integration)) states.set(spec.integration, (await getIntegration(tx, spec.integration)).activation_state);
    if (states.get(spec.integration) === "disabled") {
      disabled++;
      continue;
    }
    try {
      targets.push({ channel: ch, creds: await channelCredentials(tx, deps, brandId, ch, spec.fallback) });
    } catch (e) {
      if (e instanceof HttpError && e.code === "policy.credential_missing") noCredential.push(ch.id);
      else throw e;
    }
  }
  return { targets, channels: channels.length, disabled, noCredential };
}

function skipReason(t: { targets: Target[]; channels: number; disabled: number }): string | null {
  if (t.targets.length) return null;
  if (!t.channels) return "no_channels";
  if (t.disabled === t.channels) return "integration_disabled";
  return "no_credential";
}

async function brandToday(tx: Tx, deps: Deps, brandId: string): Promise<{ today: string; timezone: string }> {
  const b = await one<{ timezone: string }>(tx, "SELECT timezone FROM brands WHERE id = $1", [brandId]);
  const timezone = b?.timezone ?? "UTC";
  return { today: localParts(deps.now(), timezone).day, timezone };
}

async function setMetadata(tx: Tx, channelId: string, patch: Record<string, unknown>): Promise<void> {
  await tx.query("UPDATE channel_accounts SET metadata = metadata || $2::jsonb WHERE id = $1", [channelId, JSON.stringify(patch)]);
}

// Ad spend ----------------------------------------------------------------------------------------
export async function syncAdSpend(deps: Deps, brandId: string, o: SyncOptions = {}): Promise<SyncResult> {
  const actor = o.actor ?? { kind: "system", id: "meta-sync" };
  const runId = await claimRun(deps, brandId, "ad_spend", o);
  if (!runId) return { kind: "ad_spend", run_id: null, ok: true, skipped: "already_ran", counts: {}, errors: [], retryable: false };

  const prep = await deps.db.brand(brandId, async (tx) => {
    const { today } = await brandToday(tx, deps, brandId);
    const t = await targetsFor(tx, deps, brandId, ["ad_account"]);
    return { ...t, until: o.until ?? today, since: o.since ?? addDays(o.until ?? today, -INSIGHT_DAYS) };
  });
  const reason = skipReason(prep);
  if (reason) return skip(deps, brandId, "ad_spend", runId, reason, actor);

  const fetched: { target: Target; rows: MetaAdInsightRow[] }[] = [];
  const errors: SyncError[] = [];
  for (const target of prep.targets) {
    try {
      fetched.push({ target, rows: await deps.meta.getAdInsightsDaily(target.creds, target.channel.external_id, prep.since, prep.until) });
    } catch (e) {
      errors.push(toSyncError(e, deps.now(), [target.creds.accessToken], target.channel.id));
    }
  }

  return deps.db.brand(brandId, async (tx) => {
    const at = deps.now();
    let rows = 0;
    let mapped = 0;
    for (const { target, rows: list } of fetched) {
      // One row per (campaign, day): Meta may split a day across pages; sum defensively.
      const agg = new Map<string, MetaAdInsightRow & { key: string }>();
      for (const r of list) {
        const key = `${r.campaignId ?? ""}|${r.day}`;
        const prev = agg.get(key);
        if (prev) {
          prev.spendMinor += r.spendMinor;
          prev.impressions += r.impressions;
          prev.clicks += r.clicks;
          prev.leads += r.leads;
        } else agg.set(key, { ...r, key });
      }
      for (const r of agg.values()) {
        if (!DAY.test(r.day)) continue;
        await tx.query(
          `INSERT INTO ad_insights_daily (brand_id, channel_account_id, external_campaign_id, campaign_name, day, currency, spend_minor, impressions, clicks, leads, synced_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (channel_account_id, external_campaign_id, day) DO UPDATE SET campaign_name = EXCLUDED.campaign_name, currency = EXCLUDED.currency,
             spend_minor = EXCLUDED.spend_minor, impressions = EXCLUDED.impressions, clicks = EXCLUDED.clicks, leads = EXCLUDED.leads, synced_at = EXCLUDED.synced_at`,
          [brandId, target.channel.id, r.campaignId ?? "", r.campaignName, r.day, r.currency || "XXX", Math.max(0, r.spendMinor), r.impressions, r.clicks, r.leads, at],
        );
        rows++;
      }
      // Campaigns created through Mikxx: mirror into ad_spend_daily so budget checks see real spend.
      const ids = [...new Set(list.map((r) => r.campaignId).filter((x): x is string => Boolean(x)))];
      if (ids.length) {
        const camps = await many<{ id: string; external_campaign_id: string }>(tx, "SELECT id, external_campaign_id FROM ad_campaigns WHERE external_campaign_id = ANY($1)", [ids]);
        const byExt = new Map(camps.map((c) => [c.external_campaign_id, c.id]));
        for (const r of agg.values()) {
          const campaignId = r.campaignId ? byExt.get(r.campaignId) : undefined;
          if (!campaignId || !DAY.test(r.day)) continue;
          await tx.query(
            `INSERT INTO ad_spend_daily (brand_id, ad_campaign_id, day, spend_minor, impressions, clicks, leads) VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (ad_campaign_id, day) DO UPDATE SET spend_minor = EXCLUDED.spend_minor, impressions = EXCLUDED.impressions,
               clicks = EXCLUDED.clicks, leads = EXCLUDED.leads`,
            [brandId, campaignId, r.day, Math.max(0, r.spendMinor), r.impressions, r.clicks, r.leads],
          );
          mapped++;
        }
      }
      await setMetadata(tx, target.channel.id, { last_spend_sync: { at: at.toISOString(), since: prep.since, until: prep.until, rows: agg.size } });
    }
    for (const err of errors) if (err.channel_id) await setMetadata(tx, err.channel_id, { last_error: { code: err.code, message: err.message, at: err.at } });

    const counts: Record<string, number> = { accounts: prep.targets.length, accounts_failed: errors.length, rows, mapped_campaigns: mapped, no_credential: prep.noCredential.length };
    let alerts: string[] = [];
    if (fetched.length) {
      const spend = await spendVersusCaps(tx, prep.since, prep.until);
      alerts = await capAlerts(tx, brandId, spend);
      counts.alerts = alerts.length;
      await emitEvent(tx, brandId, "ad.spend_updated", {
        day: prep.until,
        since: prep.since,
        until: prep.until,
        currency: spend.currency,
        spent_day_minor: spend.dayMinor,
        month_spent_minor: spend.monthMinor,
        daily_cap_minor: spend.dailyCap,
        monthly_cap_minor: spend.monthlyCap,
        daily_cap_exceeded: spend.dailyBreaches.length > 0,
        monthly_cap_exceeded: spend.monthlyBreach,
        other_currency_rows: spend.otherCurrencyRows,
        escalation_ids: alerts,
      });
    }
    const result: SyncResult = { kind: "ad_spend", run_id: runId, ok: errors.length === 0, skipped: null, counts, errors, retryable: errors.some((e) => e.retryable) };
    await finishRun(tx, deps, runId, result);
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "meta.ad_spend_synced", targetType: "meta_sync_run", targetId: runId, metadata: { ok: result.ok, ...counts, since: prep.since, until: prep.until } });
    return result;
  });
}

interface SpendVsCaps {
  currency: string;
  dailyCap: number;
  monthlyCap: number;
  dayMinor: number;
  monthMinor: number;
  month: string;
  dailyBreaches: { day: string; spend: number }[];
  monthlyBreach: boolean;
  otherCurrencyRows: number;
}

/** Spend in the caps' currency (rows in another currency cannot be compared and are counted apart). */
async function spendVersusCaps(tx: Tx, since: string, until: string): Promise<SpendVsCaps> {
  const caps = await getCaps(tx);
  const month = until.slice(0, 7);
  const monthStart = `${month}-01`;
  const from = since < monthStart ? since : monthStart;
  const days = await many<{ day: string; s: number }>(
    tx,
    "SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(spend_minor)::bigint AS s FROM ad_insights_daily WHERE currency = $1 AND day BETWEEN $2::date AND $3::date GROUP BY day",
    [caps.currency, from, until],
  );
  const other = await one<{ n: number }>(tx, "SELECT count(*)::int AS n FROM ad_insights_daily WHERE currency <> $1 AND day BETWEEN $2::date AND $3::date", [caps.currency, from, until]);
  const byDay = new Map(days.map((d) => [d.day, Number(d.s)]));
  const monthMinor = days.filter((d) => d.day >= monthStart && d.day <= until).reduce((a, d) => a + Number(d.s), 0);
  // Caps of 0 mean "no spend allowed", so any spend breaches them.
  const dailyBreaches = days.filter((d) => d.day >= since && d.day <= until && Number(d.s) > caps.dailyCapMinor).map((d) => ({ day: d.day, spend: Number(d.s) }));
  return {
    currency: caps.currency,
    dailyCap: caps.dailyCapMinor,
    monthlyCap: caps.monthlyCapMinor,
    dayMinor: byDay.get(until) ?? 0,
    monthMinor,
    month,
    dailyBreaches,
    monthlyBreach: monthMinor > caps.monthlyCapMinor,
    otherCurrencyRows: other?.n ?? 0,
  };
}

/** One urgent inbox item per breached day and per breached month (never repeated for the same period). */
async function capAlerts(tx: Tx, brandId: string, s: SpendVsCaps): Promise<string[]> {
  const out: string[] = [];
  const open = async (ref: string, title: string, message: string, metadata: Record<string, unknown>) => {
    const existing = await one<{ id: string }>(tx, "SELECT id FROM escalations WHERE reason = 'ad_spend_cap_exceeded' AND details->>'external_ref' = $1", [ref]);
    if (existing) return;
    const e = await one<{ id: string }>(tx, "INSERT INTO escalations (brand_id, reason, priority, details) VALUES ($1,'ad_spend_cap_exceeded','urgent',$2) RETURNING id", [
      brandId,
      { title, message, external_ref: ref, source: "meta-sync", ...metadata },
    ]);
    await audit(tx, { brandId, actorKind: "system", actorId: "meta-sync", action: "ads.spend_cap_exceeded", targetType: "escalation", targetId: e!.id, metadata: { ref, ...metadata } });
    out.push(e!.id);
  };
  for (const b of s.dailyBreaches) {
    await open(`ad_cap:daily:${b.day}`, "Ad spend above the daily cap", `Meta reports ${b.spend} ${s.currency} minor units spent on ${b.day}; the daily cap is ${s.dailyCap}. Nothing was paused automatically.`, {
      day: b.day,
      spend_minor: b.spend,
      cap_minor: s.dailyCap,
    });
  }
  if (s.monthlyBreach) {
    await open(`ad_cap:monthly:${s.month}`, "Ad spend above the monthly cap", `Meta reports ${s.monthMinor} ${s.currency} minor units spent in ${s.month}; the monthly cap is ${s.monthlyCap}. Nothing was paused automatically.`, {
      month: s.month,
      spend_minor: s.monthMinor,
      cap_minor: s.monthlyCap,
    });
  }
  return out;
}

// Health --------------------------------------------------------------------------------------------
/** App access token for debug_token: META_APP_ID with the vault's app secret (or META_APP_SECRET). */
async function appAccessToken(deps: Deps): Promise<string | undefined> {
  const appId = deps.config.META_APP_ID;
  if (!appId) return undefined;
  let secret: string | null = null;
  try {
    secret = await deps.db.platform((tx) => readPlatformSecret(tx, deps, "meta.app_secret"));
  } catch {
    secret = null;
  }
  secret = secret ?? deps.config.META_APP_SECRET ?? null;
  return secret ? `${appId}|${secret}` : undefined;
}

export async function syncHealth(deps: Deps, brandId: string, o: SyncOptions = {}): Promise<SyncResult> {
  const actor = o.actor ?? { kind: "system", id: "meta-sync" };
  const runId = await claimRun(deps, brandId, "health", o);
  if (!runId) return { kind: "health", run_id: null, ok: true, skipped: "already_ran", counts: {}, errors: [], retryable: false };
  const prep = await deps.db.brand(brandId, (tx) => targetsFor(tx, deps, brandId, Object.keys(CHANNEL_SPEC) as ChannelKind[]));
  const reason = skipReason(prep);
  if (reason) return skip(deps, brandId, "health", runId, reason, actor);

  const appToken = await appAccessToken(deps);
  const secrets = [appToken ?? "", ...prep.targets.map((t) => t.creds.accessToken)];
  // One permissions check per distinct token.
  const tokenChecks = new Map<string, Promise<MetaTokenInfo>>();
  const checks: { target: Target; asset?: MetaAssetInfo; token?: MetaTokenInfo; error?: SyncError }[] = [];
  for (const target of prep.targets) {
    const c: (typeof checks)[number] = { target };
    let p = tokenChecks.get(target.creds.accessToken);
    if (!p) {
      p = deps.meta.inspectToken(target.creds, appToken);
      p.catch(() => undefined);
      tokenChecks.set(target.creds.accessToken, p);
    }
    try {
      c.token = await p;
    } catch (e) {
      c.error = toSyncError(e, deps.now(), secrets, target.channel.id);
    }
    try {
      c.asset = await deps.meta.getAssetInfo(target.creds, target.channel.kind, target.channel.external_id);
    } catch (e) {
      c.error = toSyncError(e, deps.now(), secrets, target.channel.id);
    }
    if (!c.error && c.token && !c.token.valid) c.error = { code: "token_invalid", message: "Meta reports this access token as invalid or expired", at: deps.now().toISOString(), channel_id: target.channel.id, retryable: false };
    checks.push(c);
  }

  return deps.db.brand(brandId, async (tx) => {
    const at = deps.now();
    const counts: Record<string, number> = { channels: prep.targets.length, ok: 0, restricted: 0, disabled: 0, unknown: 0, failed: 0, missing_permissions: 0, no_credential: prep.noCredential.length };
    const errors: SyncError[] = [];
    for (const c of checks) {
      const ch = c.target.channel;
      const spec = CHANNEL_SPEC[ch.kind];
      const health = c.asset?.health ?? "unknown";
      counts[health] = (counts[health] ?? 0) + 1;
      const granted = c.token?.granted ?? [];
      const missing = c.token ? spec.required.filter((p) => !granted.includes(p)) : [];
      if (missing.length) counts.missing_permissions!++;
      const permissions = c.token
        ? { required: spec.required, granted, missing, declined: c.token.declined, valid: c.token.valid, expires_at: c.token.expiresAt, type: c.token.type }
        : null;
      const fields = c.asset?.fields ?? {};
      await tx.query("INSERT INTO channel_health (brand_id, channel_account_id, checked_at, health, fields, permissions, error) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
        brandId, ch.id, at, health, fields, permissions, c.error ?? null,
      ]);
      await tx.query("DELETE FROM channel_health WHERE channel_account_id = $1 AND checked_at < $2", [ch.id, new Date(at.getTime() - HEALTH_RETENTION_DAYS * 86400_000)]);
      const hadError = Boolean((ch.metadata as { last_error?: unknown } | null)?.last_error);
      await setMetadata(tx, ch.id, {
        last_sync: { at: at.toISOString(), fields, health, missing_permissions: missing },
        last_error: c.error ? { code: c.error.code, message: c.error.message, at: c.error.at } : null,
      });
      if (c.asset?.name && !ch.display_name) await tx.query("UPDATE channel_accounts SET display_name = $2 WHERE id = $1 AND display_name IS NULL", [ch.id, c.asset.name.slice(0, 200)]);
      if (c.error) {
        counts.failed!++;
        errors.push(c.error);
        // Alert once when a channel starts failing, not on every daily check.
        if (!hadError) await emitEvent(tx, brandId, "integration.test_failed", { provider: spec.integration, error: c.error.code, missing_scopes: missing, channel_id: ch.id });
      } else if (missing.length && !hadError && !((ch.metadata as { last_sync?: { missing_permissions?: string[] } })?.last_sync?.missing_permissions?.length)) {
        await emitEvent(tx, brandId, "integration.test_failed", { provider: spec.integration, error: "missing_permissions", missing_scopes: missing, channel_id: ch.id });
      }
    }
    const result: SyncResult = { kind: "health", run_id: runId, ok: errors.length === 0, skipped: null, counts, errors, retryable: errors.some((e) => e.retryable) };
    await finishRun(tx, deps, runId, result);
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "meta.health_synced", targetType: "meta_sync_run", targetId: runId, metadata: { ok: result.ok, ...counts } });
    return result;
  });
}

// Insights --------------------------------------------------------------------------------------------
async function metricLists(tx: Tx, brandId: string): Promise<{ page: string[]; instagram: string[] }> {
  const b = await one<{ settings: { meta_insights?: { page_metrics?: unknown; instagram_metrics?: unknown } } }>(tx, "SELECT settings FROM brands WHERE id = $1", [brandId]);
  const pick = (v: unknown, d: string[]) =>
    Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && /^[a-z0-9_.]{1,80}$/.test(x)) ? (v as string[]).slice(0, 20) : d;
  return { page: pick(b?.settings?.meta_insights?.page_metrics, DEFAULT_PAGE_METRICS), instagram: pick(b?.settings?.meta_insights?.instagram_metrics, DEFAULT_INSTAGRAM_METRICS) };
}

export async function syncInsights(deps: Deps, brandId: string, o: SyncOptions = {}): Promise<SyncResult> {
  const actor = o.actor ?? { kind: "system", id: "meta-sync" };
  const runId = await claimRun(deps, brandId, "insights", o);
  if (!runId) return { kind: "insights", run_id: null, ok: true, skipped: "already_ran", counts: {}, errors: [], retryable: false };
  const prep = await deps.db.brand(brandId, async (tx) => {
    const { today } = await brandToday(tx, deps, brandId);
    const until = o.until ?? today;
    return { ...(await targetsFor(tx, deps, brandId, ["facebook_page", "instagram_account"])), metrics: await metricLists(tx, brandId), until, since: o.since ?? addDays(until, -INSIGHT_DAYS) };
  });
  const reason = skipReason(prep);
  if (reason) return skip(deps, brandId, "insights", runId, reason, actor);

  const fetched: { target: Target; points: MetaInsightPoint[]; failedMetrics: string[] }[] = [];
  const errors: SyncError[] = [];
  for (const target of prep.targets) {
    const ig = target.channel.kind === "instagram_account";
    const metrics = ig ? prep.metrics.instagram : prep.metrics.page;
    const call = (m: string[]) =>
      ig ? deps.meta.getInstagramInsights(target.creds, target.channel.external_id, m, prep.since, prep.until) : deps.meta.getPageInsights(target.creds, target.channel.external_id, m, prep.since, prep.until);
    try {
      fetched.push({ target, points: await call(metrics), failedMetrics: [] });
    } catch (e) {
      // An invalid or retired metric fails the whole request: fall back to one metric per call.
      if (e instanceof GraphApiError && e.kind === "invalid_request" && metrics.length > 1) {
        const points: MetaInsightPoint[] = [];
        const failedMetrics: string[] = [];
        for (const m of metrics) {
          try {
            points.push(...(await call([m])));
          } catch (e2) {
            if (e2 instanceof GraphApiError && e2.kind === "invalid_request") failedMetrics.push(m);
            else {
              errors.push(toSyncError(e2, deps.now(), [target.creds.accessToken], target.channel.id));
              break;
            }
          }
        }
        fetched.push({ target, points, failedMetrics });
      } else errors.push(toSyncError(e, deps.now(), [target.creds.accessToken], target.channel.id));
    }
  }

  return deps.db.brand(brandId, async (tx) => {
    const at = deps.now();
    let points = 0;
    let failedMetrics = 0;
    for (const f of fetched) {
      for (const p of f.points) {
        if (!DAY.test(p.day) || !Number.isFinite(p.value)) continue;
        await tx.query(
          `INSERT INTO social_insights_daily (brand_id, channel_account_id, metric, day, value, synced_at) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (channel_account_id, metric, day) DO UPDATE SET value = EXCLUDED.value, synced_at = EXCLUDED.synced_at`,
          [brandId, f.target.channel.id, p.metric.slice(0, 80), p.day, p.value, at],
        );
        points++;
      }
      failedMetrics += f.failedMetrics.length;
      await setMetadata(tx, f.target.channel.id, { last_insights_sync: { at: at.toISOString(), points: f.points.length, failed_metrics: f.failedMetrics } });
    }
    for (const err of errors) if (err.channel_id) await setMetadata(tx, err.channel_id, { last_error: { code: err.code, message: err.message, at: err.at } });
    const counts = { channels: prep.targets.length, channels_failed: errors.length, points, failed_metrics: failedMetrics, no_credential: prep.noCredential.length };
    const result: SyncResult = { kind: "insights", run_id: runId, ok: errors.length === 0, skipped: null, counts, errors, retryable: errors.some((e) => e.retryable) };
    await finishRun(tx, deps, runId, result);
    await audit(tx, { brandId, actorKind: actor.kind, actorId: actor.id, action: "meta.insights_synced", targetType: "meta_sync_run", targetId: runId, metadata: { ok: result.ok, ...counts } });
    return result;
  });
}

// Orchestration -----------------------------------------------------------------------------------------
const RUNNERS: Record<SyncKind, (deps: Deps, brandId: string, o: SyncOptions) => Promise<SyncResult>> = {
  ad_spend: syncAdSpend,
  health: syncHealth,
  insights: syncInsights,
};

export async function syncMeta(deps: Deps, brandId: string, kinds: SyncKind[], o: SyncOptions = {}): Promise<SyncResult[]> {
  const out: SyncResult[] = [];
  for (const k of SYNC_KINDS) if (kinds.includes(k)) out.push(await RUNNERS[k](deps, brandId, o));
  return out;
}

export class MetaSyncRetry extends Error {}

/** Worker job: the daily run for one brand-local day. Throws (so the queue retries) only on transient failures. */
export async function runScheduledMetaSync(deps: Deps, brandId: string, localDay: string): Promise<SyncResult[]> {
  if (!DAY.test(localDay)) throw new Error("bad local day");
  const results = await syncMeta(deps, brandId, SYNC_KINDS, { trigger: "schedule", localDay, actor: { kind: "system", id: "worker:meta-sync" } });
  if (results.some((r) => !r.ok && r.retryable)) throw new MetaSyncRetry(`meta sync for ${brandId} had transient failures`);
  return results;
}

/**
 * Called from the worker sweep: queues the daily job for every active brand with Meta assets
 * once its local time passes 02:30 and no scheduled run exists for that local day yet.
 */
export async function scheduleDailyMetaSync(deps: Deps): Promise<number> {
  const now = deps.now();
  const due = await deps.db.platform(async (tx) => {
    const brands = await many<{ id: string; timezone: string }>(
      tx,
      "SELECT b.id, b.timezone FROM brands b WHERE b.status = 'active' AND EXISTS (SELECT 1 FROM channel_accounts c WHERE c.brand_id = b.id)",
    );
    const out: { brandId: string; day: string }[] = [];
    for (const b of brands) {
      const local = localParts(now, b.timezone);
      if (local.minutes < SCHEDULE_LOCAL_MINUTES) continue;
      const ran = await one(tx, "SELECT 1 FROM meta_sync_runs WHERE brand_id = $1 AND trigger = 'schedule' AND local_day = $2 LIMIT 1", [b.id, local.day]);
      if (!ran) out.push({ brandId: b.id, day: local.day });
    }
    return out;
  });
  for (const d of due) await deps.queue.enqueue("meta", "daily", { brandId: d.brandId, day: d.day }, { jobId: `meta-daily-${d.brandId}-${d.day}` });
  return due.length;
}
