import { Building2, CheckSquare, KeyRound, Megaphone, Phone, Plus, Workflow, XCircle } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { get } from "../api.ts";
import { useSession } from "../session.tsx";
import { Chip, Empty, LoadState, Stat, Status, useLoad } from "../ui.tsx";

const PROVIDERS = ["whatsapp", "meta_graph", "meta_marketing", "anthropic"];
const SHORT: Record<string, string> = { whatsapp: "WA", meta_graph: "Meta", meta_marketing: "Ads", anthropic: "AI" };
const tone = (s?: { status: string; activation_state: string }) =>
  !s ? "" : s.status === "live_verified" ? "ok" : s.status === "sandbox_verified" ? "info" : s.status === "failing" ? "danger" : s.status === "configured" ? "warn" : "";

/** Every brand side by side. The superadmin sees all brands; others see the brands they belong to. */
export function BrandsPage() {
  const { me, brands, setBrandId } = useSession();
  const nav = useNavigate();
  const o = useLoad(me?.is_superadmin ? () => get<any>("/v1/admin/overview") : null, [me?.is_superadmin]);
  const rows: any[] = me?.is_superadmin ? (o.data?.brands ?? []) : brands.map((x: any) => ({ id: x.id, name: x.name, slug: x.slug, status: "active" }));
  const total = (k: string) => rows.reduce((a, r) => a + Number(r[k] ?? 0), 0);
  const open = (id: string) => {
    setBrandId(id);
    nav("/");
  };

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Brands</h1>
        {me?.is_superadmin && (
          <Link to="/admin" className="btn primary">
            <Plus size={16} aria-hidden />
            New
          </Link>
        )}
      </div>
      {me?.is_superadmin && (
        <div className="grid cols-4">
          <Stat icon={Building2} label="Brands" value={rows.length} />
          <Stat icon={CheckSquare} label="Pending approvals" value={total("pending_approvals")} tone={total("pending_approvals") ? "warn" : undefined} />
          <Stat icon={Workflow} label="Active runs" value={total("runs_active")} />
          <Stat icon={XCircle} label="Failed runs 24h" value={total("runs_failed_24h")} tone={total("runs_failed_24h") ? "danger" : undefined} />
        </div>
      )}
      <LoadState loading={!!me?.is_superadmin && o.loading} error={o.error}>
        {rows.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Brand</th>
                <th>Status</th>
                {me?.is_superadmin && (
                  <>
                    <th>Integrations</th>
                    <th>Workflows</th>
                    <th>Runs</th>
                    <th>Assets</th>
                    <th>Contacts</th>
                    <th>Approvals</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const m = o.data?.integration_matrix?.[r.id] ?? {};
                return (
                  <tr key={r.id} className="click" tabIndex={0} onClick={() => open(r.id)} onKeyDown={(e) => e.key === "Enter" && open(r.id)}>
                    <td>
                      <div style={{ fontWeight: 550 }}>{r.name}</div>
                      <div className="faint mono">{r.slug}</div>
                    </td>
                    <td>
                      <Status value={r.status} />
                    </td>
                    {me?.is_superadmin && (
                      <>
                        <td>
                          <div className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                            {PROVIDERS.map((p) => (
                              <span key={p} className="chip" title={`${p}: ${m[p]?.status ?? "not configured"} · ${m[p]?.activation_state ?? "disabled"}`}>
                                <span className={`dot ${tone(m[p])}`} aria-hidden />
                                {SHORT[p]}
                              </span>
                            ))}
                          </div>
                        </td>
                        <td className="faint">
                          {r.workflows_enabled} on · {r.custom_enabled}/{r.custom_workflows} custom
                        </td>
                        <td className="faint">
                          {r.runs_active} active
                          {r.runs_failed_24h > 0 && <span style={{ color: "var(--danger)" }}> · {r.runs_failed_24h} failed</span>}
                        </td>
                        <td>
                          <div className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                            <Chip icon={KeyRound}>{r.credentials}</Chip>
                            <Chip icon={Phone}>{r.whatsapp_numbers}</Chip>
                            <Chip icon={Megaphone}>{r.ad_accounts}</Chip>
                          </div>
                        </td>
                        <td className="faint">{r.contacts}</td>
                        <td>{r.pending_approvals > 0 ? <Chip tone="warn">{r.pending_approvals}</Chip> : <span className="faint">0</span>}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <Empty icon={Building2} text="No brands" />
        )}
      </LoadState>
      <span className="faint">Each brand's keys, contacts, numbers, ad accounts, workflows, budgets and reports are isolated by row-level security.</span>
    </div>
  );
}
