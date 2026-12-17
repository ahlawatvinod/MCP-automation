/**
 * Two-person approval check against a deployed environment, through the normal API only
 * (no database access, nothing bypassed).
 *
 *   AUTOMATION_URL=https://automation-staging.mikxx.com SMOKE_BRAND_SLUG=mikxx \
 *   SMOKE_EMAIL=<superadmin> SMOKE_PASSWORD=... \
 *   SMOKE_REQUESTER_EMAIL=<brand admin> SMOKE_REQUESTER_PASSWORD=... npm run staging:approval
 *
 * The requester is a brand admin who is not a superadmin (superadmins enable workflows directly
 * by design: docs/DECISIONS-PENDING.md #25). Without SMOKE_REQUESTER_*, SMOKE_BOOTSTRAP_REQUESTER=1
 * has the superadmin create one ("staging-requester-<random>@example.com", random password that
 * is not printed) and give it the brand_admin role on the brand.
 *
 * Steps, on workflow MX-001 (Platform Health Probe: reads platform health, sends nothing):
 *  1. The brand admin asks to enable it → 202 + approval request; it stays disabled.
 *  2. A manual run is refused while it is disabled.
 *  3. The brand admin tries to approve their own request → refused.
 *  4. The superadmin (a different person) approves → the workflow is enabled.
 *  5. A run is started → the worker executes it through Redis → succeeded.
 *  6. The brand admin disables it again (switching off needs no approval).
 * Exits 1 on any failure.
 */
import { randomBytes } from "node:crypto";

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`set ${k}`);
  return v.replace(/\/$/, "");
};
const BASE = need("AUTOMATION_URL");
const SLUG = need("SMOKE_BRAND_SLUG");
const WORKFLOW = process.env.SMOKE_APPROVAL_WORKFLOW ?? "MX-001";

const checks: { step: string; ok: boolean; detail?: string }[] = [];
const check = (step: string, ok: boolean, detail?: string) => {
  checks.push({ step, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${step}${detail ? `  (${detail})` : ""}`);
  return ok;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
async function call(method: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: J }> {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: J = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, json };
}
async function login(email: string, password: string): Promise<string | null> {
  const r = await call("POST", "/v1/auth/login", null, { email, password });
  return r.status === 200 ? (r.json.token as string) : null;
}
const isEnabled = (j: J) => j?.enabled === true || j?.config?.enabled === true;

async function main() {
  const root = await login(need("SMOKE_EMAIL"), need("SMOKE_PASSWORD"));
  if (!check("superadmin signs in", !!root)) return;
  const me = await call("GET", "/v1/me", root);
  const brand = (me.json?.brands ?? []).find((x: { slug: string }) => x.slug === SLUG);
  const brandId: string | undefined = brand?.brand_id ?? brand?.id;
  if (!check(`brand "${SLUG}" found`, !!brandId)) return;

  let requester: string | null = null;
  if (process.env.SMOKE_REQUESTER_EMAIL) {
    requester = await login(process.env.SMOKE_REQUESTER_EMAIL, need("SMOKE_REQUESTER_PASSWORD"));
  } else if (process.env.SMOKE_BOOTSTRAP_REQUESTER === "1") {
    const email = `staging-requester-${randomBytes(3).toString("hex")}@example.com`;
    const password = randomBytes(24).toString("base64url");
    const u = await call("POST", "/v1/admin/users", root, { email, name: "Staging requester", password });
    check("brand admin account created (not a superadmin)", u.status === 201 && u.json?.is_superadmin === false, String(u.status));
    const m = await call("PUT", `/v1/brands/${brandId}/members`, root, { user_id: u.json?.id, role: "brand_admin" });
    check("brand_admin role granted on the brand", m.status === 200, String(m.status));
    requester = await login(email, password);
  }
  if (!check("brand admin (requester) signs in", !!requester)) return;
  const who = await call("GET", "/v1/me", requester);
  check("requester is not a superadmin", who.json?.is_superadmin === false);

  const cfg = `/v1/brands/${brandId}/workflows/${WORKFLOW}/config`;
  const before = await call("GET", cfg, requester);
  check(`${WORKFLOW} starts disabled`, before.status === 200 && !isEnabled(before.json), String(before.status));

  // 1. Request
  const req = await call("PUT", cfg, requester, { enabled: true, justification: "Staging two-person approval check" });
  const approvalId: string | undefined = req.json?.approval_id;
  check("enable request creates an approval (HTTP 202)", req.status === 202 && !!approvalId, String(req.status));
  check("still disabled while the approval is pending", !isEnabled((await call("GET", cfg, requester)).json));

  // 2. Run refused while disabled
  const early = await call("POST", `/v1/brands/${brandId}/workflows/${WORKFLOW}/run`, requester, {});
  check("manual run refused while disabled", early.status >= 400 && early.status < 500, `${early.status} ${early.json?.error?.code ?? ""}`);

  // 3. Self-approval refused
  const self = await call("POST", `/v1/brands/${brandId}/approvals/${approvalId}/decision`, requester, { decision: "approve", comment: "self" });
  check("requester cannot approve their own request", self.status === 403, `${self.status} ${self.json?.error?.code ?? ""}`);
  check("still disabled after the refused self-approval", !isEnabled((await call("GET", cfg, requester)).json));

  // 4. A different person approves
  const ok = await call("POST", `/v1/brands/${brandId}/approvals/${approvalId}/decision`, root, { decision: "approve", comment: "Staging two-person approval check" });
  check("a different person (superadmin) approves", ok.status === 200, `${ok.status} ${ok.json?.status ?? ""}`);
  const ap = await call("GET", `/v1/brands/${brandId}/approvals/${approvalId}`, requester);
  const apStatus = ap.json?.status ?? ap.json?.approval?.status;
  check("approval recorded and executed", ["approved", "executed"].includes(apStatus), apStatus);
  check(`${WORKFLOW} enabled after approval`, isEnabled((await call("GET", cfg, requester)).json));

  // 5. Background execution
  const run = await call("POST", `/v1/brands/${brandId}/workflows/${WORKFLOW}/run`, requester, {});
  const runId: string | undefined = run.json?.run_id;
  check("run queued (HTTP 202)", run.status === 202 && !!runId, String(run.status));
  let status = "";
  for (let i = 0; i < 45 && runId; i++) {
    const list = await call("GET", `/v1/brands/${brandId}/workflow-runs?limit=50`, requester);
    const items: { id: string; status: string }[] = list.json?.items ?? list.json?.runs ?? list.json ?? [];
    status = items.find?.((x) => x.id === runId)?.status ?? status;
    if (["succeeded", "failed", "blocked", "cancelled"].includes(status)) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  check("worker executed the run", status === "succeeded", status || "not found");

  // 6. Switch off again
  const off = await call("PUT", cfg, requester, { enabled: false, justification: "End of staging approval check" });
  check(`${WORKFLOW} disabled again`, off.status === 200 && !isEnabled((await call("GET", cfg, requester)).json), String(off.status));
}

main()
  .catch((e: Error) => check("approval check run", false, e.message))
  .finally(() => {
    const failed = checks.filter((c) => !c.ok).length;
    console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
    process.exit(failed ? 1 : 0);
  });
