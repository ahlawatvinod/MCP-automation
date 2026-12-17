import { Gauge, KanbanSquare, List, Plus, UserPlus } from "lucide-react";
import { useState } from "react";
import { b, get, patch, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, Status, Switch, fmtDate, useAction, useLoad } from "../ui.tsx";

const STAGES = ["new", "contacted", "qualified", "proposal", "customer", "lost"];

export function LeadsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [view, setView] = useState<"pipeline" | "leads">("pipeline");
  const [adding, setAdding] = useState(false);
  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Leads & CRM</h1>
        <Seg
          label="View"
          value={view}
          onChange={setView}
          options={[
            { value: "pipeline", label: "Pipeline", icon: KanbanSquare },
            { value: "leads", label: "Leads", icon: List },
          ]}
        />
        {can(role, "write") && <IconButton icon={UserPlus} label="New lead" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      {view === "pipeline" ? <Pipeline brandId={brandId} /> : <LeadList brandId={brandId} />}
      <NewLead brandId={brandId} open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

function Pipeline({ brandId }: { brandId: string }) {
  const { role } = useSession();
  const { run } = useAction();
  const pipe = useLoad(() => get<any>(b(brandId, "/crm/pipeline")), [brandId]);
  const contacts = useLoad(() => get<{ items: any[] }>(b(brandId, "/contacts?limit=200")), [brandId]);
  const counts: Record<string, number> = Object.fromEntries((pipe.data?.items ?? pipe.data?.stages ?? []).map((s: any) => [s.stage ?? s.crm_stage, s.count]));
  const stages = Array.from(new Set([...STAGES, ...Object.keys(counts)]));

  return (
    <LoadState loading={pipe.loading || contacts.loading} error={pipe.error}>
      <div className="kanban">
        {stages.map((s) => {
          const people = (contacts.data?.items ?? []).filter((c) => (c.crm_stage ?? "new") === s);
          return (
            <div className="lane" key={s}>
              <div className="row">
                <strong style={{ flex: 1, textTransform: "capitalize" }}>{s}</strong>
                <Chip>{counts[s] ?? people.length}</Chip>
              </div>
              {people.slice(0, 50).map((c) => (
                <div className="card flat" key={c.id} style={{ padding: 10, gap: 6 }}>
                  <div style={{ fontWeight: 550 }}>{c.name ?? c.phone_e164}</div>
                  <div className="row">
                    <Chip icon={Gauge}>{c.lead_score ?? 0}</Chip>
                    {can(role, "write") && (
                      <Select
                        label="Stage"
                        compact
                        value={s}
                        options={stages}
                        onChange={async (e) => (await run(() => patch(b(brandId, `/contacts/${c.id}/stage`), { crm_stage: e.target.value }), "Moved")) && (pipe.reload(), contacts.reload())}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </LoadState>
  );
}

function LeadList({ brandId }: { brandId: string }) {
  const { role } = useSession();
  const { run, busy } = useAction();
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, "/leads?limit=200")), [brandId]);
  return (
    <Card>
      <LoadState loading={list.loading} error={list.error}>
        {list.data?.items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Contact</th>
                <th>Source</th>
                <th>Score</th>
                <th>Status</th>
                <th>Received</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.items.map((l) => (
                <tr key={l.id}>
                  <td style={{ fontWeight: 550 }}>{l.contact_name ?? l.name ?? l.phone_e164 ?? "—"}</td>
                  <td className="faint">{l.source}</td>
                  <td>{l.score ?? "—"}</td>
                  <td>
                    <Status value={l.status} />
                  </td>
                  <td className="faint">{fmtDate(l.created_at)}</td>
                  <td>{can(role, "write") && <IconButton icon={Gauge} label="Score" disabled={busy} onClick={async () => (await run(() => post(b(brandId, `/leads/${l.id}/score`)), "Scored")) && list.reload()} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty icon={UserPlus} text="No leads" />
        )}
      </LoadState>
    </Card>
  );
}

function NewLead({ brandId, open, onClose }: { brandId: string; open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ name: "", phone: "", email: "", source: "manual", marketing: false, evidence: "" });
  const { run, busy } = useAction();
  return (
    <Drawer open={open} onClose={onClose} title="New lead">
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Field label="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
      <Field label="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
      <Select label="Source" value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} options={["manual", "website_form", "meta_lead_ad", "whatsapp", "import"]} />
      <Switch label="Marketing opt-in given" checked={f.marketing} onChange={(v) => setF({ ...f, marketing: v })} />
      {f.marketing && <Field label="Evidence (form, wording, time)" value={f.evidence} onChange={(e) => setF({ ...f, evidence: e.target.value })} />}
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={(!f.phone && !f.email) || (f.marketing && !f.evidence)}
        onClick={async () => {
          const body = {
            source: f.source,
            contact: { name: f.name || undefined, phone: f.phone || undefined, email: f.email || undefined },
            consent: f.marketing ? { marketing: true, evidence: { note: f.evidence, via: "dashboard" } } : undefined,
          };
          if (await run(() => post(b(brandId, "/leads"), body), "Saved")) onClose();
        }}
      >
        Save
      </Button>
    </Drawer>
  );
}
