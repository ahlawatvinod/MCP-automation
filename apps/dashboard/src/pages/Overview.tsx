import { AlertTriangle, CheckSquare, Inbox, Plug, Power, Radio, ShieldCheck } from "lucide-react";
import { Link } from "react-router-dom";
import { b, get } from "../api.ts";
import { useBrand, useSession } from "../session.tsx";
import { Card, Chip, Empty, LoadState, Stat, Status, fmtDate, useLoad } from "../ui.tsx";

const PROVIDERS = ["whatsapp", "meta_graph", "meta_marketing", "anthropic"];
export const PROVIDER_LABEL: Record<string, string> = { whatsapp: "WhatsApp", meta_graph: "Meta Graph", meta_marketing: "Meta Ads", anthropic: "Claude" };

interface Integration {
  provider: string;
  status: string;
  activation_state: string;
  last_test_at?: string | null;
}

export function OverviewPage() {
  const brandId = useBrand();
  const { me, brands } = useSession();
  const ready = useLoad(() => get("/readyz"), []);
  const approvals = useLoad(brandId ? () => get<{ items: any[] }>(b(brandId, "/approvals?status=pending&limit=6")) : null, [brandId]);
  const summary = useLoad(brandId ? () => get<any>(b(brandId, "/analytics/summary")) : null, [brandId]);
  const integ = useLoad(brandId ? () => get<{ items: Integration[] }>(b(brandId, "/integrations")) : null, [brandId]);
  const admin = useLoad(me?.is_superadmin ? () => get<{ brands: any[] }>("/v1/admin/overview") : null, [me?.is_superadmin]);

  const s = summary.data ?? {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = k.split(".").reduce<any>((o, p) => (o == null ? o : o[p]), s);
      if (v != null) return v;
    }
    return "—";
  };

  return (
    <div className="page">
      <h1>Overview</h1>
      <div className="grid cols-4">
        <Stat icon={CheckSquare} label="Pending approvals" value={approvals.data?.items.length ?? "—"} tone={approvals.data?.items.length ? "warn" : undefined} />
        <Stat icon={AlertTriangle} label="Open escalations" value={pick("escalations.open", "open_escalations")} />
        <Stat icon={Inbox} label="Messages (7d)" value={pick("messages.last_7d", "messages.total", "messages_7d")} />
        <Stat icon={Radio} label="Mode" value={ready.data?.outbound_paused ? "Paused" : ready.data?.live_mode ? "Live" : "Sandbox"} tone={ready.data?.outbound_paused ? "danger" : ready.data?.live_mode ? "ok" : "info"} />
      </div>

      <div className="grid cols-2">
        <Card title="Approvals" icon={CheckSquare} actions={<Link className="btn" to="/approvals">Open</Link>}>
          <LoadState loading={approvals.loading} error={approvals.error}>
            {approvals.data?.items.length ? (
              <div className="list">
                {approvals.data.items.map((a) => (
                  <Link key={a.id} to={`/approvals?id=${a.id}`} className="item click">
                    <div className="grow">
                      <div className="title">{a.title}</div>
                      <div className="faint">{fmtDate(a.created_at)}</div>
                    </div>
                    <Status value={a.risk} />
                  </Link>
                ))}
              </div>
            ) : (
              <Empty icon={ShieldCheck} text="Nothing waiting" />
            )}
          </LoadState>
        </Card>

        <Card title="Integrations" icon={Plug} actions={<Link className="btn" to="/integrations">Manage</Link>}>
          <LoadState loading={integ.loading} error={integ.error}>
            <div className="list">
              {PROVIDERS.map((p) => {
                const row = integ.data?.items.find((i) => i.provider === p);
                return (
                  <div key={p} className="item">
                    <span className="grow title">{PROVIDER_LABEL[p]}</span>
                    <Status value={row?.status ?? "not_configured"} />
                    <Status value={row?.activation_state ?? "disabled"} />
                  </div>
                );
              })}
            </div>
            <span className="faint">Verified states come only from real test calls.</span>
          </LoadState>
        </Card>
      </div>

      {me?.is_superadmin && (
        <Card title="All brands" icon={Power}>
          <LoadState loading={admin.loading} error={admin.error}>
            <IntegrationMatrix rows={admin.data?.brands ?? brands.map((x) => ({ id: x.id, name: x.name }))} />
          </LoadState>
        </Card>
      )}
    </div>
  );
}

function IntegrationMatrix({ rows }: { rows: any[] }) {
  if (!rows.length) return <Empty icon={Plug} text="No brands" />;
  return (
    <div className="matrix" style={{ gridTemplateColumns: `minmax(140px,1.4fr) repeat(${PROVIDERS.length}, minmax(110px,1fr)) 90px` }}>
      <span className="hcell">Brand</span>
      {PROVIDERS.map((p) => (
        <span key={p} className="hcell">
          {PROVIDER_LABEL[p]}
        </span>
      ))}
      <span className="hcell">Pending</span>
      {rows.map((r) => {
        const integ: any[] = r.integrations ?? [];
        return [
          <span key={r.id} className="cell" style={{ fontWeight: 550 }}>
            {r.name}
          </span>,
          ...PROVIDERS.map((p) => {
            const i = integ.find((x) => x.provider === p);
            return (
              <span key={r.id + p} className="cell">
                <Status value={i?.status ?? "not_configured"} />
              </span>
            );
          }),
          <span key={r.id + "pa"} className="cell">
            {r.pending_approvals ? <Chip tone="warn">{r.pending_approvals}</Chip> : <span className="faint">0</span>}
          </span>,
        ];
      })}
    </div>
  );
}
