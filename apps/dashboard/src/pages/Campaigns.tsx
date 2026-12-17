import { Megaphone, Pause, Plus, Rocket, UsersRound } from "lucide-react";
import { useState } from "react";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Select, Stat, Status, fmtDate, useAction, useLoad } from "../ui.tsx";

export function CampaignsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, "/campaigns?limit=100")), [brandId]);

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Campaigns</h1>
        {can(role, "write") && <IconButton icon={Plus} label="New campaign" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      <Card>
        <LoadState loading={list.loading} error={list.error}>
          {list.data?.items.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Status</th>
                  <th>Recipients</th>
                  <th>Scheduled</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.id} className="click" tabIndex={0} onClick={() => setOpen(c.id)} onKeyDown={(e) => e.key === "Enter" && setOpen(c.id)}>
                    <td style={{ fontWeight: 550 }}>{c.name}</td>
                    <td>
                      <Status value={c.status} />
                    </td>
                    <td>{c.stats?.recipients ?? c.recipient_count ?? "—"}</td>
                    <td className="faint">{fmtDate(c.scheduled_at)}</td>
                    <td className="faint">{fmtDate(c.updated_at ?? c.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={Megaphone} text="No campaigns" />
          )}
        </LoadState>
      </Card>
      <CampaignDrawer brandId={brandId} id={open} onClose={() => setOpen(null)} onChange={list.reload} />
      <NewCampaign brandId={brandId} open={adding} onClose={() => setAdding(false)} onDone={list.reload} />
    </div>
  );
}

function CampaignDrawer({ brandId, id, onClose, onChange }: { brandId: string; id: string | null; onClose: () => void; onChange: () => void }) {
  const { role } = useSession();
  const { run, busy } = useAction();
  const [preview, setPreview] = useState<{ eligible: number; excluded: Record<string, number> } | null>(null);
  const c = useLoad(id ? () => get<any>(b(brandId, `/campaigns/${id}`)) : null, [id, brandId]);
  const d = c.data;

  return (
    <Drawer
      open={!!id}
      onClose={() => {
        setPreview(null);
        onClose();
      }}
      title={d?.name ?? "Campaign"}
    >
      <LoadState loading={c.loading} error={c.error}>
        {d && (
          <>
            <div className="row">
              <Status value={d.status} />
              {d.approval_id && <Chip tone="warn">approval pending</Chip>}
            </div>
            <div className="grid cols-2">
              <Stat icon={UsersRound} label="Recipients" value={d.stats?.recipients ?? "—"} />
              <Stat icon={Rocket} label="Sent" value={d.stats?.sent ?? "—"} />
            </div>
            <span className="faint">Audience</span>
            <pre className="code">{JSON.stringify(d.audience_filter ?? {}, null, 2)}</pre>
            <div className="row">
              <Button icon={UsersRound} busy={busy} onClick={async () => setPreview((await run(() => post<any>(b(brandId, `/campaigns/${id}/preview-audience`)), "Preview ready")) ?? null)}>
                Preview audience
              </Button>
            </div>
            {preview && (
              <Card flat>
                <div className="row">
                  <Chip tone="ok">{preview.eligible} eligible</Chip>
                </div>
                <div className="list">
                  {Object.entries(preview.excluded ?? {}).map(([reason, n]) => (
                    <div className="item" key={reason}>
                      <span className="grow">{reason.replace(/_/g, " ")}</span>
                      <Chip tone="warn">{n}</Chip>
                    </div>
                  ))}
                  {!Object.keys(preview.excluded ?? {}).length && <span className="faint">No exclusions</span>}
                </div>
              </Card>
            )}
            {can(role, "write") && (
              <div className="row end">
                {["running", "scheduled"].includes(d.status) && (
                  <Button variant="danger" icon={Pause} busy={busy} onClick={async () => (await run(() => post(b(brandId, `/campaigns/${id}/pause`)), "Paused")) && (c.reload(), onChange())}>
                    Pause
                  </Button>
                )}
                {d.status === "draft" && (
                  <Button variant="primary" icon={Rocket} busy={busy} onClick={async () => (await run(() => post(b(brandId, `/campaigns/${id}/request-launch`)))) && (c.reload(), onChange())}>
                    Request launch
                  </Button>
                )}
              </div>
            )}
            <span className="faint">Launch always needs approval. Large audiences need two.</span>
          </>
        )}
      </LoadState>
    </Drawer>
  );
}

function NewCampaign({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: "", template_id: "", tags: "", crm_stage: "", min_lead_score: "", scheduled_at: "" });
  const { run, busy } = useAction();
  const templates = useLoad(open ? () => get<{ items: any[] }>(b(brandId, "/templates")) : null, [open, brandId]);
  const approved = (templates.data?.items ?? []).filter((t) => t.status === "approved" || t.status === "APPROVED");

  return (
    <Drawer open={open} onClose={onClose} title="New campaign">
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Select
        label="Approved template"
        value={f.template_id}
        onChange={(e) => setF({ ...f, template_id: e.target.value })}
        options={[{ value: "", label: approved.length ? "Choose" : "None approved" }, ...approved.map((t) => ({ value: t.id, label: `${t.name} · ${t.language}` }))]}
      />
      <Field label="Tags (comma separated)" value={f.tags} onChange={(e) => setF({ ...f, tags: e.target.value })} />
      <Select label="CRM stage" value={f.crm_stage} onChange={(e) => setF({ ...f, crm_stage: e.target.value })} options={["", "new", "contacted", "qualified", "proposal", "customer", "lost"]} />
      <Field label="Min lead score" type="number" value={f.min_lead_score} onChange={(e) => setF({ ...f, min_lead_score: e.target.value })} />
      <Field label="Schedule" type="datetime-local" value={f.scheduled_at} onChange={(e) => setF({ ...f, scheduled_at: e.target.value })} />
      <span className="faint">Opted-out and non-consented contacts are excluded automatically.</span>
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={!f.name || !f.template_id}
        onClick={async () => {
          const audience_filter: Record<string, unknown> = {};
          if (f.tags) audience_filter.tags = f.tags.split(",").map((s) => s.trim()).filter(Boolean);
          if (f.crm_stage) audience_filter.crm_stage = f.crm_stage;
          if (f.min_lead_score) audience_filter.min_lead_score = Number(f.min_lead_score);
          const body = { name: f.name, template_id: f.template_id, audience_filter, scheduled_at: f.scheduled_at ? new Date(f.scheduled_at).toISOString() : undefined };
          if (await run(() => post(b(brandId, "/campaigns"), body), "Draft saved")) {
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
