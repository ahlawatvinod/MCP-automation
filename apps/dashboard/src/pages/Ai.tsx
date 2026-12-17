import { Activity, Bot, CircleCheck, Gauge, PlugZap, Save, ShieldAlert, Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import { b, get, put, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Empty, Field, IconButton, LoadState, Seg, Select, Stat, Status, Switch, fmtDate, useAction, useLoad } from "../ui.tsx";

const usd = (v?: number | null) => (v == null ? "—" : `$${v > 0 && v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`);
const tokens = (n?: number) => (n == null ? "—" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));

/** Per-brand AI: settings (raising spend goes to approval), budget meter, usage, breaker, test. */
export function AiPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const admin = can(role, "admin");
  const ai = useLoad(() => get<any>(b(brandId, "/ai")), [brandId]);
  const [group, setGroup] = useState<"day" | "model">("day");
  const usage = useLoad(() => get<any>(b(brandId, `/ai/usage?group=${group}`)), [brandId, group]);
  const { run, busy } = useAction();
  const o = ai.data;

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>AI</h1>
        {admin && <IconButton icon={PlugZap} label="Test connection" disabled={busy} onClick={async () => (await run(() => post(b(brandId, "/ai/test")), "Tested")) && ai.reload()} />}
      </div>
      <LoadState loading={ai.loading && !o} error={ai.error}>
        {o && (
          <>
            <div className="grid cols-4">
              <Stat icon={Bot} label="Model" value={o.settings.enabled ? (o.models.find((m: any) => m.id === o.settings.model)?.label ?? o.settings.model) : "Off"} />
              <Stat icon={Wallet} label="This month (est.)" value={`${usd(o.budget.month_spent_usd)} / ${usd(o.budget.month_cap_usd)}`} />
              <Stat icon={Activity} label="Breaker" value={<Chip tone={o.breaker.state === "closed" ? "ok" : o.breaker.state === "open" ? "danger" : "warn"}>{o.breaker.state.replace("_", " ")}</Chip>} />
              <Stat icon={CircleCheck} label="Last test" value={<Status value={o.integration.status} />} />
            </div>
            <Meter budget={o.budget} />
            <div className="grid cols-2">
              <SettingsCard brandId={brandId} o={o} admin={admin} onSaved={ai.reload} />
              <Card title="Connection" icon={PlugZap}>
                <div className="row">
                  <Chip tone={o.key.source === "none" ? "warn" : "info"}>key: {o.key.source}</Chip>
                  {o.key.fingerprint && <code className="faint">{o.key.fingerprint}</code>}
                </div>
                <span className="faint">Tested {fmtDate(o.integration.last_test_at)}</span>
                {o.integration.last_test_result?.ok === false && (
                  <Chip tone="danger" icon={ShieldAlert}>
                    {String(o.integration.last_test_result.error ?? "error")}: {String(o.integration.last_test_result.message ?? "")}
                  </Chip>
                )}
                {o.breaker.state !== "closed" && (
                  <Chip tone="warn" icon={ShieldAlert}>
                    {o.breaker.consecutive_failures} failures · until {fmtDate(o.breaker.open_until)}
                  </Chip>
                )}
                {o.pending_approval && <Chip tone="warn">Awaiting approval: {Object.keys(o.pending_approval.changes).join(", ")}</Chip>}
              </Card>
            </div>
          </>
        )}
      </LoadState>
      <Card
        title="Usage (estimated)"
        icon={Gauge}
        actions={<Seg label="Group by" value={group} onChange={setGroup} options={[{ value: "day", label: "Day" }, { value: "model", label: "Model" }]} />}
      >
        <LoadState loading={usage.loading && !usage.data} error={usage.error}>
          {usage.data?.series?.length ? (
            <>
              {group === "day" && <Bars series={usage.data.series} />}
              <table className="table">
                <thead>
                  <tr>
                    <th>{group === "day" ? "Day" : "Model"}</th>
                    <th>Calls</th>
                    <th>Handed over</th>
                    <th>Skipped</th>
                    <th>Tokens in / out</th>
                    <th>Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.data.series.map((r: any) => (
                    <tr key={r.key}>
                      <td style={{ fontWeight: 550 }}>{r.key}</td>
                      <td>{r.calls}</td>
                      <td>{r.handed_over + r.errors}</td>
                      <td>{r.skipped}</td>
                      <td className="faint">
                        {tokens(r.input_tokens + r.cache_read_tokens + r.cache_write_tokens)} / {tokens(r.output_tokens)}
                      </td>
                      <td>{usd(r.cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <Empty icon={Gauge} text="No AI usage this month" />
          )}
        </LoadState>
      </Card>
      {o && <span className="faint">Costs are estimates from token counts · {o.prices_source}</span>}
    </div>
  );
}

function Meter({ budget }: { budget: any }) {
  const ratio = Math.min(1, budget.month_used_ratio ?? (budget.state === "zero" ? 1 : 0));
  const tone = budget.state === "exceeded" || budget.state === "zero" ? "danger" : budget.state === "warning" ? "warn" : "ok";
  const label = { ok: "Within budget", warning: "Over 80%", exceeded: "Budget reached · people handle replies", zero: "Budget 0 · people handle replies" }[budget.state as string] ?? budget.state;
  return (
    <Card flat>
      <div className="row">
        <Chip tone={tone} icon={tone === "ok" ? CircleCheck : ShieldAlert}>
          {label}
        </Chip>
        <span style={{ flex: 1 }} />
        <span className="faint">
          {Math.round(ratio * 100)}% · today {usd(budget.day_spent_usd)}
          {budget.day_cap_usd != null ? ` / ${usd(budget.day_cap_usd)}` : ""}
        </span>
      </div>
      <div role="meter" aria-label="Monthly AI budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)} style={{ height: 8, borderRadius: 4, background: "var(--surface-3)", overflow: "hidden" }}>
        <div style={{ width: `${ratio * 100}%`, height: "100%", borderRadius: 4, background: `var(--${tone})` }} />
      </div>
    </Card>
  );
}

/** Estimated cost per day: one series, so no legend; hover shows the value. */
function Bars({ series }: { series: any[] }) {
  const max = Math.max(...series.map((r) => r.cost_usd), 0.000001);
  return (
    <div role="img" aria-label="Estimated AI cost per day" style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 120, padding: "8px 0" }}>
      {series.map((r) => (
        <div key={r.key} data-tip={`${r.key} · ${usd(r.cost_usd)} · ${r.calls} calls`} title={`${r.key}: ${usd(r.cost_usd)}`} style={{ flex: 1, height: "100%", display: "flex", alignItems: "flex-end", maxWidth: 40 }}>
          <div style={{ width: "100%", height: `${Math.max(2, (r.cost_usd / max) * 100)}%`, background: "var(--accent)", borderRadius: "4px 4px 0 0" }} />
        </div>
      ))}
    </div>
  );
}

function SettingsCard({ brandId, o, admin, onSaved }: { brandId: string; o: any; admin: boolean; onSaved: () => void }) {
  const init = () => ({
    enabled: o.settings.enabled as boolean,
    model: o.settings.model as string,
    effort: o.settings.effort as string,
    min_confidence: String(o.settings.min_confidence),
    monthly_budget_usd: String(o.settings.monthly_budget_usd),
    daily_budget_usd: o.settings.daily_budget_usd == null ? "" : String(o.settings.daily_budget_usd),
  });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [o]); // eslint-disable-line react-hooks/exhaustive-deps
  const { run, busy } = useAction();
  const models = o.models.filter((m: any) => m.allowed || m.id === o.settings.model);
  return (
    <Card title="Settings" icon={Bot}>
      <Switch label="AI replies" checked={f.enabled} onChange={(v) => setF({ ...f, enabled: v })} />
      <Select
        label="Model"
        value={f.model}
        disabled={!admin}
        onChange={(e) => setF({ ...f, model: e.target.value })}
        options={models.map((m: any) => ({ value: m.id, label: `${m.label} · $${m.price_usd_per_mtok.input}/$${m.price_usd_per_mtok.output} per MTok` }))}
      />
      <Select label="Effort" value={f.effort} disabled={!admin} onChange={(e) => setF({ ...f, effort: e.target.value })} options={o.efforts} />
      <div className="grid cols-3">
        <Field label="Monthly budget (USD)" type="number" min={0} step="0.01" value={f.monthly_budget_usd} disabled={!admin} onChange={(e) => setF({ ...f, monthly_budget_usd: e.target.value })} />
        <Field label="Daily budget (USD)" type="number" min={0} step="0.01" value={f.daily_budget_usd} disabled={!admin} onChange={(e) => setF({ ...f, daily_budget_usd: e.target.value })} />
        <Field label="Min confidence" type="number" min={0} max={1} step="0.05" value={f.min_confidence} disabled={!admin} onChange={(e) => setF({ ...f, min_confidence: e.target.value })} />
      </div>
      {admin && (
        <div className="row end">
          <Button
            variant="primary"
            icon={Save}
            busy={busy}
            onClick={async () => {
              const body = {
                enabled: f.enabled,
                model: f.model,
                effort: f.effort,
                min_confidence: Number(f.min_confidence),
                monthly_budget_usd: Number(f.monthly_budget_usd),
                daily_budget_usd: f.daily_budget_usd === "" ? null : Number(f.daily_budget_usd),
              };
              if (await run(() => put(b(brandId, "/ai"), body), "Saved")) onSaved();
            }}
          >
            Save
          </Button>
        </div>
      )}
      <span className="faint">Lowering applies now · raising spend needs approval</span>
    </Card>
  );
}
