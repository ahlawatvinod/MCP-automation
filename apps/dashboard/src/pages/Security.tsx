import { CheckCircle2, KeyRound, Lock, OctagonPause, Radio, ScrollText, ShieldCheck, Users, Wallet, Webhook, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { b, get } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Card, Chip, Empty, LoadState, fmtDate, fmtMoney, useLoad } from "../ui.tsx";

const SECURITY_ACTIONS = /^(credential|api_key|oauth|integration|member|user|auth|platform|brand\.|ads\.budget|custom_workflow\.enable|workflow\.enable|approval)/;
const ROLES: { role: string; read: boolean; write: boolean; decide: boolean; admin: boolean }[] = [
  { role: "viewer", read: true, write: false, decide: false, admin: false },
  { role: "operator", read: true, write: true, decide: false, admin: false },
  { role: "approver", read: true, write: true, decide: true, admin: false },
  { role: "brand_admin", read: true, write: true, decide: true, admin: true },
  { role: "superadmin", read: true, write: true, decide: true, admin: true },
];

function Check({ ok, label, detail, warn }: { ok: boolean; label: string; detail?: ReactNode; warn?: boolean }) {
  return (
    <div className="item">
      {ok ? <CheckCircle2 size={16} color="var(--ok)" aria-label="OK" /> : <XCircle size={16} color={warn ? "var(--warn)" : "var(--danger)"} aria-label="Attention" />}
      <span className="grow">{label}</span>
      {detail && <span className="faint">{detail}</span>}
    </div>
  );
}

/** Security posture for the selected brand: safety switches, secrets, webhooks, tokens, roles and recent sensitive changes. */
export function SecurityPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const admin = can(role, "admin");
  const ready = useLoad(() => get<any>("/readyz"), []);
  const center = useLoad(brandId && admin ? () => get<any>(b(brandId, "/integration-center")) : null, [brandId, admin]);
  const budget = useLoad(brandId ? () => get<any>(b(brandId, "/ads/budget")) : null, [brandId]);
  const audit = useLoad(brandId && can(role, "decide") ? () => get<{ items: any[] }>(b(brandId, "/audit?limit=300")) : null, [brandId, role]);
  const items: any[] = center.data?.items ?? [];
  const wa = items.find((i) => i.key === "whatsapp");
  const creds = items.flatMap((i) => i.credentials ?? []);
  const expiring = items.filter((i) => i.token?.alert);
  const events = (audit.data?.items ?? []).filter((e) => SECURITY_ACTIONS.test(e.action)).slice(0, 40);

  return (
    <div className="page">
      <h1>Security</h1>
      <div className="grid cols-2">
        <Card title="Safety switches" icon={ShieldCheck}>
          <LoadState loading={ready.loading} error={ready.error}>
            <div className="list">
              <Check ok={!ready.data?.live_mode} warn label="Live mode" detail={ready.data?.live_mode ? "on" : "off (sandbox)"} />
              <Check ok={ready.data?.transport !== "live"} warn label="Outbound transport" detail={ready.data?.transport ?? "—"} />
              <Check ok label="Emergency pause" detail={ready.data?.outbound_paused ? "paused" : "ready"} />
              <Check ok label="Two-person approval for sensitive actions" detail="requester cannot approve" />
              <Check
                ok={!budget.data || (Number(budget.data.daily_cap_minor ?? 0) === 0 && Number(budget.data.monthly_cap_minor ?? 0) === 0)}
                warn
                label="Ad spend caps"
                detail={budget.data ? `${fmtMoney(budget.data.daily_cap_minor, budget.data.currency)} / day · ${fmtMoney(budget.data.monthly_cap_minor, budget.data.currency)} / month` : "—"}
              />
            </div>
          </LoadState>
        </Card>
        <Card title="Secrets and webhooks" icon={Lock}>
          {admin ? (
            <LoadState loading={center.loading} error={center.error}>
              <div className="list">
                <Check ok label="Credentials encrypted at rest (AES-GCM)" detail={`${creds.length} stored · fingerprints only`} />
                <Check ok={!!wa?.webhooks?.signature_secret_configured} warn label="Webhook signature secret" detail={wa?.webhooks?.signature_secret_configured ? "set" : "not set"} />
                <Check ok={!!wa?.webhooks?.verify_token_configured} warn label="Webhook verify token" detail={wa?.webhooks?.verify_token_configured ? "set" : "not set"} />
                <Check ok={!expiring.length} label="Tokens expiring within 7 days" detail={expiring.map((i) => i.name).join(", ") || "none"} />
                <Check ok={!items.some((i) => i.status === "error")} label="Integrations failing" detail={items.filter((i) => i.status === "error").map((i) => i.name).join(", ") || "none"} />
              </div>
            </LoadState>
          ) : (
            <span className="faint">Brand admins only</span>
          )}
        </Card>
      </div>
      <Card title="Roles" icon={Users}>
        <table className="table">
          <thead>
            <tr>
              <th>Role</th>
              <th>Read</th>
              <th>Create and edit</th>
              <th>Approve</th>
              <th>Credentials, members</th>
            </tr>
          </thead>
          <tbody>
            {ROLES.map((r) => (
              <tr key={r.role}>
                <td>
                  <Chip tone={r.role === role ? "accent" : undefined}>{r.role.replace("_", " ")}</Chip>
                </td>
                {[r.read, r.write, r.decide, r.admin].map((v, i) => (
                  <td key={i}>{v ? <CheckCircle2 size={15} color="var(--ok)" aria-label="yes" /> : <span className="faint">—</span>}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <span className="faint">MCP keys and Claude connections carry their own scopes and never approve.</span>
      </Card>
      <div className="grid cols-3">
        <Link to="/connections" className="item" style={{ color: "inherit", textDecoration: "none" }}>
          <KeyRound size={16} aria-hidden />
          <span className="grow">Keys and connected apps</span>
        </Link>
        <Link to="/integrations" className="item" style={{ color: "inherit", textDecoration: "none" }}>
          <Webhook size={16} aria-hidden />
          <span className="grow">Integrations</span>
        </Link>
        <Link to="/ads" className="item" style={{ color: "inherit", textDecoration: "none" }}>
          <Wallet size={16} aria-hidden />
          <span className="grow">Ad budget</span>
        </Link>
      </div>
      <Card title="Recent sensitive changes" icon={ScrollText} actions={<Link to="/audit" className="faint">All</Link>}>
        <LoadState loading={audit.loading} error={audit.error}>
          {events.length ? (
            <div className="timeline">
              {events.map((e) => (
                <div className="ev" key={e.id}>
                  <span className="when">{fmtDate(e.created_at)}</span>
                  <span className="mono">{e.action}</span>
                  <span className="faint">
                    {e.actor_kind}
                    {e.target_id ? ` · ${String(e.target_id).slice(0, 40)}` : ""}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={audit.data ? ShieldCheck : OctagonPause} text={audit.data ? "Nothing recent" : "Approvers and admins only"} />
          )}
        </LoadState>
      </Card>
      <span className="faint">
        <Radio size={12} aria-hidden /> Production stays untouched from staging; live sending, publishing and ad spend stay off until approved.
      </span>
    </div>
  );
}
