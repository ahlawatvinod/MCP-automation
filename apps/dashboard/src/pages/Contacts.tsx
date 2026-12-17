import { Ban, Contact, Plus, Search, ShieldCheck, ShieldOff } from "lucide-react";
import { useState } from "react";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Confirm, Drawer, Empty, Field, IconButton, LoadState, Select, Status, fmtDate, useAction, useLoad } from "../ui.tsx";

export function ContactsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, `/contacts?limit=200${q ? `&q=${encodeURIComponent(q)}` : ""}`)), [brandId, q]);

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Contacts</h1>
        <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
        {can(role, "write") && <IconButton icon={Plus} label="New contact" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      <Card>
        <LoadState loading={list.loading} error={list.error}>
          {list.data?.items.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Phone</th>
                  <th>Stage</th>
                  <th>Score</th>
                  <th>Marketing</th>
                  <th>Last inbound</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.id} className="click" tabIndex={0} onClick={() => setOpen(c.id)} onKeyDown={(e) => e.key === "Enter" && setOpen(c.id)}>
                    <td style={{ fontWeight: 550 }}>{c.name ?? "—"}</td>
                    <td className="mono">{c.phone_e164 ?? "—"}</td>
                    <td>
                      <Status value={c.crm_stage} />
                    </td>
                    <td>{c.lead_score}</td>
                    <td>{c.opted_out_at ? <Chip tone="danger" icon={Ban}>opted out</Chip> : <Status value={consentOf(c, "whatsapp", "marketing")} />}</td>
                    <td className="faint">{fmtDate(c.last_inbound_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={Contact} text="No contacts" />
          )}
        </LoadState>
      </Card>
      <ContactDrawer brandId={brandId} id={open} onClose={() => setOpen(null)} onChange={list.reload} />
      <NewContact brandId={brandId} open={adding} onClose={() => setAdding(false)} onDone={list.reload} />
    </div>
  );
}

function consentOf(c: any, channel: string, purpose: string): string {
  const list: any[] = c.consent ?? c.consents ?? [];
  return list.find((x) => x.channel === channel && x.purpose === purpose)?.status ?? c.marketing_consent ?? "none";
}

function ContactDrawer({ brandId, id, onClose, onChange }: { brandId: string; id: string | null; onClose: () => void; onChange: () => void }) {
  const { role } = useSession();
  const { run, busy } = useAction();
  const [confirmOut, setConfirmOut] = useState(false);
  const c = useLoad(id ? () => get<any>(b(brandId, `/contacts/${id}`)) : null, [id, brandId]);
  const d = c.data;

  async function consent(purpose: string, status: "granted" | "revoked") {
    const r = await run(() => post(b(brandId, `/contacts/${id}/consent`), { channel: "whatsapp", purpose, status, source: "admin", evidence: { via: "dashboard" } }), "Consent saved");
    if (r) {
      c.reload();
      onChange();
    }
  }

  return (
    <Drawer open={!!id} onClose={onClose} title={d?.name ?? d?.phone_e164 ?? "Contact"}>
      <LoadState loading={c.loading} error={c.error}>
        {d && (
          <>
            <div className="row">
              <Status value={d.crm_stage} />
              <Chip>score {d.lead_score}</Chip>
              {d.opted_out_at && <Chip tone="danger" icon={Ban}>opted out {fmtDate(d.opted_out_at)}</Chip>}
            </div>
            <div className="list">
              {["marketing", "transactional", "support"].map((p) => {
                const s = consentOf(d, "whatsapp", p);
                return (
                  <div className="item" key={p}>
                    <span className="grow title">WhatsApp · {p}</span>
                    <Status value={s} />
                    {can(role, "write") && (
                      <>
                        <IconButton icon={ShieldCheck} label="Record opt-in" variant="ok" disabled={busy} onClick={() => consent(p, "granted")} />
                        <IconButton icon={ShieldOff} label="Record opt-out" variant="danger" disabled={busy} onClick={() => consent(p, "revoked")} />
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <span className="faint">Consent is an append-only log. Opt-in needs customer evidence.</span>
            {(d.consent_history ?? d.consent_events)?.length > 0 && <pre className="code">{JSON.stringify(d.consent_history ?? d.consent_events, null, 2)}</pre>}
            {can(role, "write") && !d.opted_out_at && (
              <Button variant="danger" icon={Ban} onClick={() => setConfirmOut(true)}>
                Opt out of everything
              </Button>
            )}
            <Confirm
              open={confirmOut}
              title="Opt out this contact?"
              confirm="Opt out"
              tone="danger"
              onCancel={() => setConfirmOut(false)}
              onConfirm={async () => {
                setConfirmOut(false);
                if (await run(() => post(b(brandId, `/contacts/${id}/opt-out`), { source: "admin" }), "Opted out")) {
                  c.reload();
                  onChange();
                }
              }}
            />
          </>
        )}
      </LoadState>
    </Drawer>
  );
}

function NewContact({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ phone: "", name: "", email: "", source: "manual" });
  const { run, busy } = useAction();
  return (
    <Drawer open={open} onClose={onClose} title="New contact">
      <Field label="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Field label="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
      <Select label="Source" value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })} options={["manual", "website_form", "import", "whatsapp"]} />
      <span className="faint">No consent is assumed. Record opt-in separately with evidence.</span>
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        onClick={async () => {
          const r = await run(() => post(b(brandId, "/contacts"), { phone: f.phone, name: f.name || undefined, email: f.email || undefined, source: f.source }), "Saved");
          if (r) {
            onDone();
            onClose();
            setF({ phone: "", name: "", email: "", source: "manual" });
          }
        }}
      >
        Save
      </Button>
    </Drawer>
  );
}
