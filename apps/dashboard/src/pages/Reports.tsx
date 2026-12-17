import { AlertTriangle, BarChart3, CheckCircle2, Download, MessageSquare, MousePointerClick, ShieldOff, Target, TrendingUp, Users, Wallet, Workflow, XCircle } from "lucide-react";
import { useState } from "react";
import { b, get } from "../api.ts";
import { useBrand } from "../session.tsx";
import { Card, Chip, Empty, IconButton, LoadState, Seg, Stat, fmtMoney, useLoad } from "../ui.tsx";

const sum = (m?: Record<string, number>) => Object.values(m ?? {}).reduce((a, b) => a + Number(b), 0);

function Bars({ data }: { data?: Record<string, number> }) {
  const rows = Object.entries(data ?? {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...rows.map((r) => r[1]));
  if (!rows.length) return <span className="faint">No data</span>;
  return (
    <div className="grid" style={{ gap: 6 }}>
      {rows.map(([k, v]) => (
        <div key={k} className="row" style={{ flexWrap: "nowrap", gap: 8 }}>
          <span className="faint" style={{ width: 130, flex: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {k.replace(/_/g, " ")}
          </span>
          <div style={{ flex: 1, background: "var(--surface-2)", borderRadius: 4, height: 10 }}>
            <div style={{ width: `${(v / max) * 100}%`, background: "var(--accent)", height: 10, borderRadius: 4 }} />
          </div>
          <span className="mono" style={{ width: 48, textAlign: "right" }}>
            {v}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Brand reports: messaging, consent, leads, campaigns, ads, workflows. Everything here is read-only. */
export function ReportsPage() {
  const brandId = useBrand();
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const s = useLoad(brandId ? () => get<any>(b(brandId, `/analytics/summary?days=${days}`)) : null, [brandId, days]);
  const wf = useLoad(brandId ? () => get<any>(b(brandId, "/workflow-dashboard")) : null, [brandId]);
  const d = s.data;
  const failing = (wf.data?.items ?? []).filter((w: any) => w.failures_7d > 0).sort((a: any, b: any) => b.failures_7d - a.failures_7d).slice(0, 8);
  const runs7 = (wf.data?.items ?? []).reduce((a: number, w: any) => a + w.runs_7d, 0);
  const fails7 = (wf.data?.items ?? []).reduce((a: number, w: any) => a + w.failures_7d, 0);
  const download = () => {
    const blob = new Blob([JSON.stringify({ generated_at: new Date().toISOString(), summary: d, workflows: wf.data?.counts }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `report-${days}d.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Reports</h1>
        <Seg
          label="Window"
          value={days}
          onChange={setDays}
          options={[
            { value: "7", label: "7d" },
            { value: "30", label: "30d" },
            { value: "90", label: "90d" },
          ]}
        />
        <IconButton icon={Download} label="Download JSON" disabled={!d} onClick={download} />
      </div>
      <LoadState loading={s.loading && !d} error={s.error}>
        {d ? (
          <>
            <div className="grid cols-4">
              <Stat icon={MessageSquare} label="Messages" value={d.messages.total} />
              <Stat icon={Users} label="Contacts" value={d.consent.contacts} />
              <Stat icon={ShieldOff} label="Opted out" value={d.consent.opted_out} />
              <Stat icon={TrendingUp} label="Leads" value={sum(d.leads.by_status)} />
              <Stat icon={Wallet} label="Ad spend (month)" value={fmtMoney(d.ads.spend_minor)} />
              <Stat icon={MousePointerClick} label="Ad clicks" value={d.ads.clicks} />
              <Stat icon={Workflow} label="Runs 7d" value={wf.data ? runs7 : "—"} />
              <Stat icon={XCircle} label="Failed runs 7d" value={wf.data ? fails7 : "—"} tone={fails7 ? "danger" : undefined} />
            </div>
            <div className="grid cols-2">
              <Card title="Outbound messages" icon={MessageSquare}>
                <Bars data={d.messages.outbound_by_status} />
              </Card>
              <Card title="Blocked sends" icon={AlertTriangle}>
                <Bars data={d.messages.blocked_by_reason} />
              </Card>
              <Card title="Leads by source" icon={TrendingUp}>
                <Bars data={d.leads.by_source} />
              </Card>
              <Card title="Leads by status" icon={CheckCircle2}>
                <Bars data={d.leads.by_status} />
              </Card>
              <Card title="Campaign recipients" icon={BarChart3}>
                <Bars data={d.campaigns.recipients_by_status} />
              </Card>
              <Card title="Ad campaigns" icon={Target}>
                <Bars data={d.ads.campaigns_by_status} />
              </Card>
              <Card title="WhatsApp marketing consent" icon={Users}>
                <Bars data={d.consent.whatsapp_marketing} />
              </Card>
              <Card title="Most failures (7d)" icon={XCircle}>
                {failing.length ? (
                  <div className="list">
                    {failing.map((w: any) => (
                      <div className="item" key={w.id}>
                        <span className="mono">{w.id}</span>
                        <span className="grow">{w.name}</span>
                        <Chip tone="danger">{w.failures_7d}</Chip>
                      </div>
                    ))}
                  </div>
                ) : (
                  <span className="faint">None</span>
                )}
              </Card>
            </div>
          </>
        ) : (
          <Empty icon={BarChart3} text="No data" />
        )}
      </LoadState>
    </div>
  );
}
