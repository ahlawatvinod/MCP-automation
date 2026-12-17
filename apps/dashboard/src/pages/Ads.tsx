import { CirclePlay, CloudUpload, Gauge, Pause, Plus, Target, Wallet } from "lucide-react";
import { useState } from "react";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Drawer, Empty, Field, IconButton, LoadState, Select, Stat, Status, fmtMoney, useAction, useLoad } from "../ui.tsx";

export function AdsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [adding, setAdding] = useState(false);
  const [budgetFor, setBudgetFor] = useState<any>(null);
  const { run, busy } = useAction();
  const budget = useLoad(() => get<any>(b(brandId, "/ads/budget")), [brandId]);
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, "/ads/campaigns?limit=100")), [brandId]);
  const cur = budget.data?.currency ?? "INR";
  const act = async (fn: () => Promise<unknown>, ok?: string) => (await run(fn, ok)) && list.reload();

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Ads</h1>
        {can(role, "write") && <IconButton icon={Plus} label="New ad campaign" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      <LoadState loading={budget.loading} error={budget.error}>
        <div className="grid cols-4">
          <Stat icon={Wallet} label="Daily cap" value={fmtMoney(budget.data?.daily_cap_minor, cur)} />
          <Stat icon={Wallet} label="Monthly cap" value={fmtMoney(budget.data?.monthly_cap_minor, cur)} />
          <Stat icon={Gauge} label="Per campaign" value={fmtMoney(budget.data?.per_campaign_daily_cap_minor ?? budget.data?.campaign_daily_cap_minor, cur)} />
          <Stat icon={Target} label="Spent this month" value={fmtMoney(budget.data?.spent_month_minor ?? budget.data?.month_spend_minor, cur)} />
        </div>
      </LoadState>
      <Card>
        <LoadState loading={list.loading} error={list.error}>
          {list.data?.items.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Objective</th>
                  <th>Daily</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.id}>
                    <td style={{ fontWeight: 550 }}>{c.name}</td>
                    <td className="faint">{c.objective}</td>
                    <td>{fmtMoney(c.daily_budget_minor, cur)}</td>
                    <td>
                      <Status value={c.status} />
                    </td>
                    <td>
                      {can(role, "write") && (
                        <div className="row end" style={{ flexWrap: "nowrap" }}>
                          {c.status === "draft" && <IconButton icon={CloudUpload} label="Request create (paused)" disabled={busy} onClick={() => act(() => post(b(brandId, `/ads/campaigns/${c.id}/request-create`)))} />}
                          {["created_paused", "paused"].includes(c.status) && (
                            <IconButton icon={CirclePlay} label="Request activate" variant="accent" disabled={busy} onClick={() => act(() => post(b(brandId, `/ads/campaigns/${c.id}/request-activate`)))} />
                          )}
                          <IconButton icon={Wallet} label="Request budget change" disabled={busy} onClick={() => setBudgetFor(c)} />
                          {c.status === "active" && <IconButton icon={Pause} label="Pause now" variant="danger" disabled={busy} onClick={() => act(() => post(b(brandId, `/ads/campaigns/${c.id}/pause`)), "Paused")} />}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={Target} text="No ad campaigns" />
          )}
        </LoadState>
      </Card>
      <span className="faint">Campaigns are created paused. Activation needs two approvers. Pause is always immediate.</span>
      <NewAd brandId={brandId} open={adding} onClose={() => setAdding(false)} onDone={list.reload} />
      <BudgetDrawer brandId={brandId} campaign={budgetFor} currency={cur} onClose={() => setBudgetFor(null)} onDone={list.reload} />
    </div>
  );
}

function BudgetDrawer({ brandId, campaign, currency, onClose, onDone }: { brandId: string; campaign: any; currency: string; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState("");
  const { run, busy } = useAction();
  return (
    <Drawer open={!!campaign} onClose={onClose} title={campaign?.name ?? "Budget"}>
      <span className="muted">Now {fmtMoney(campaign?.daily_budget_minor, currency)} / day</span>
      <Field label={`New daily budget (${currency})`} type="number" min={1} value={v} onChange={(e) => setV(e.target.value)} />
      <Button
        variant="primary"
        icon={Wallet}
        busy={busy}
        disabled={!v}
        onClick={async () => {
          if (await run(() => post(b(brandId, `/ads/campaigns/${campaign.id}/request-budget`), { daily_budget_minor: Math.round(Number(v) * 100) }))) {
            onDone();
            onClose();
            setV("");
          }
        }}
      >
        Request change
      </Button>
    </Drawer>
  );
}

function NewAd({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ ad_account_id: "", name: "", objective: "OUTCOME_LEADS", daily: "" });
  const { run, busy } = useAction();
  const channels = useLoad(open ? () => get<{ items: any[] }>(b(brandId, "/channels")) : null, [open, brandId]);
  const accounts = (channels.data?.items ?? []).filter((c) => c.kind === "ad_account" || c.kind === "meta_ad_account");
  return (
    <Drawer open={open} onClose={onClose} title="New ad campaign">
      <Select
        label="Ad account"
        value={f.ad_account_id}
        onChange={(e) => setF({ ...f, ad_account_id: e.target.value })}
        options={[{ value: "", label: accounts.length ? "Choose" : "None connected" }, ...accounts.map((c) => ({ value: c.id, label: c.display_name ?? c.external_id }))]}
      />
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Select label="Objective" value={f.objective} onChange={(e) => setF({ ...f, objective: e.target.value })} options={["OUTCOME_LEADS", "OUTCOME_TRAFFIC", "OUTCOME_ENGAGEMENT", "OUTCOME_AWARENESS", "OUTCOME_SALES"]} />
      <Field label="Daily budget" type="number" min={1} value={f.daily} onChange={(e) => setF({ ...f, daily: e.target.value })} />
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={!f.ad_account_id || !f.name || !f.daily}
        onClick={async () => {
          const body = { ad_account_id: f.ad_account_id, name: f.name, objective: f.objective, daily_budget_minor: Math.round(Number(f.daily) * 100) };
          if (await run(() => post(b(brandId, "/ads/campaigns"), body), "Draft saved")) {
            onDone();
            onClose();
          }
        }}
      >
        Save draft
      </Button>
    </Drawer>
  );
}
