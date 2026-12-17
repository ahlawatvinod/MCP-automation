import { FlaskConical, KeyRound, Link2, Plug, Plus, Rocket, Trash2 } from "lucide-react";
import { useState } from "react";
import { ListChecks } from "lucide-react";
import { Link } from "react-router-dom";
import { b, del, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { PROVIDER_LABEL } from "./Overview.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Select, Status, fmtDate, useAction, useLoad } from "../ui.tsx";

const PROVIDERS = ["whatsapp", "meta_graph", "meta_marketing", "anthropic"];
const CRED_PROVIDERS = ["whatsapp", "meta_app", "meta_marketing", "anthropic", "smtp", "custom"];
const CHANNEL_KINDS = ["waba", "whatsapp_phone", "facebook_page", "instagram_account", "ad_account", "lead_form"];

export function IntegrationsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const admin = can(role, "admin");
  const { run, busy } = useAction();
  const [addCred, setAddCred] = useState(false);
  const [addChan, setAddChan] = useState(false);
  const ints = useLoad(() => get<{ items: any[] }>(b(brandId, "/integrations")), [brandId]);
  const creds = useLoad(admin ? () => get<{ items: any[] }>(b(brandId, "/credentials")) : null, [brandId, admin]);
  const chans = useLoad(() => get<{ items: any[] }>(b(brandId, "/channels")), [brandId]);
  const byProvider = Object.fromEntries((ints.data?.items ?? []).map((i) => [i.provider, i]));

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Integrations</h1>
        {admin && (
          <Link to="/setup" className="icon-btn filled" aria-label="Setup wizard" data-tip="Setup wizard">
            <ListChecks size={18} aria-hidden />
          </Link>
        )}
      </div>
      <Card title="Status" icon={Plug}>
        <LoadState loading={ints.loading} error={ints.error}>
          <div className="list">
            {PROVIDERS.map((p) => {
              const i = byProvider[p] ?? { status: "not_configured", activation_state: "disabled" };
              return (
                <div className="item" key={p}>
                  <div className="grow">
                    <div className="title">{PROVIDER_LABEL[p] ?? p}</div>
                    <div className="faint">
                      {i.last_test_at ? `Tested ${fmtDate(i.last_test_at)}` : "Never tested"}
                      {i.last_test_result?.error ? ` · ${String(i.last_test_result.error).slice(0, 80)}` : ""}
                    </div>
                  </div>
                  <Status value={i.status} />
                  <Status value={i.activation_state} />
                  {admin && (
                    <>
                      <IconButton icon={FlaskConical} label="Run real test" disabled={busy} onClick={async () => (await run(() => post(b(brandId, `/integrations/${p}/test`)), "Test finished")) && ints.reload()} />
                      <IconButton
                        icon={Rocket}
                        label={i.status === "sandbox_verified" || i.status === "live_verified" ? "Request live" : "Activate sandbox"}
                        variant="accent"
                        disabled={busy || i.status === "not_configured"}
                        onClick={async () =>
                          (await run(() => post(b(brandId, `/integrations/${p}/activate`), { state: i.status === "sandbox_verified" || i.status === "live_verified" ? "live" : "sandbox" }), "Activated")) && ints.reload()
                        }
                      />
                    </>
                  )}
                </div>
              );
            })}
          </div>
          <span className="faint">Verified only after a successful real call. Live needs sandbox verification and approval.</span>
        </LoadState>
      </Card>
      <div className="grid cols-2">
        {admin && (
          <Card title="Credentials" icon={KeyRound} actions={<IconButton icon={Plus} label="Add credential" onClick={() => setAddCred(true)} />}>
            <LoadState loading={creds.loading} error={creds.error}>
              {creds.data?.items.length ? (
                <div className="list">
                  {creds.data.items.map((c) => (
                    <div className="item" key={c.id}>
                      <KeyRound size={16} className="muted" aria-hidden />
                      <div className="grow">
                        <div className="title">
                          {c.provider} · {c.label}
                        </div>
                        <div className="mono faint">{c.fingerprint}</div>
                      </div>
                      <Status value={c.environment} />
                    </div>
                  ))}
                </div>
              ) : (
                <Empty icon={KeyRound} text="None stored" />
              )}
            </LoadState>
          </Card>
        )}
        <Card title="Channels" icon={Link2} actions={admin && <IconButton icon={Plus} label="Add channel" onClick={() => setAddChan(true)} />}>
          <LoadState loading={chans.loading} error={chans.error}>
            {chans.data?.items.length ? (
              <div className="list">
                {chans.data.items.map((c) => (
                  <div className="item" key={c.id}>
                    <div className="grow">
                      <div className="title">{c.display_name ?? c.external_id}</div>
                      <div className="faint">
                        {c.kind} · <span className="mono">{c.external_id}</span>
                        {c.test_recipients?.length ? ` · ${c.test_recipients.length} test recipients` : ""}
                      </div>
                    </div>
                    {admin && <IconButton icon={Trash2} label="Remove" variant="danger" disabled={busy} onClick={async () => (await run(() => del(b(brandId, `/channels/${c.id}`)), "Removed")) && chans.reload()} />}
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={Link2} text="None connected" />
            )}
          </LoadState>
        </Card>
      </div>
      <AddCredential brandId={brandId} open={addCred} onClose={() => setAddCred(false)} onDone={() => (creds.reload(), ints.reload())} />
      <AddChannel brandId={brandId} creds={creds.data?.items ?? []} open={addChan} onClose={() => setAddChan(false)} onDone={chans.reload} />
    </div>
  );
}

function AddCredential({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ provider: "whatsapp", label: "default", environment: "sandbox", secret: "" });
  const { run, busy } = useAction();
  const close = () => {
    setF((x) => ({ ...x, secret: "" }));
    onClose();
  };
  return (
    <Drawer open={open} onClose={close} title="Add credential">
      <Select label="Provider" value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })} options={CRED_PROVIDERS} />
      <Field label="Label" value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} />
      <Select label="Environment" value={f.environment} onChange={(e) => setF({ ...f, environment: e.target.value })} options={["sandbox", "live"]} />
      <Field label="Secret" type="password" autoComplete="off" icon={KeyRound} value={f.secret} onChange={(e) => setF({ ...f, secret: e.target.value })} />
      <span className="faint">Encrypted at rest. Only a fingerprint is ever shown.</span>
      <Button
        variant="primary"
        icon={KeyRound}
        busy={busy}
        disabled={!f.secret}
        onClick={async () => {
          if (await run(() => post(b(brandId, "/credentials"), f), "Stored")) {
            onDone();
            close();
          }
        }}
      >
        Store
      </Button>
    </Drawer>
  );
}

function AddChannel({ brandId, creds, open, onClose, onDone }: { brandId: string; creds: any[]; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ kind: "whatsapp_phone", external_id: "", display_name: "", credential_id: "", test_recipients: "" });
  const { run, busy } = useAction();
  return (
    <Drawer open={open} onClose={onClose} title="Add channel">
      <Select label="Kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })} options={CHANNEL_KINDS} />
      <Field label="External ID" value={f.external_id} onChange={(e) => setF({ ...f, external_id: e.target.value })} />
      <Field label="Display name" value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} />
      <Select label="Credential" value={f.credential_id} onChange={(e) => setF({ ...f, credential_id: e.target.value })} options={[{ value: "", label: "Brand default" }, ...creds.map((c) => ({ value: c.id, label: `${c.provider} · ${c.label}` }))]} />
      <Field label="Test recipients (E.164, comma separated)" value={f.test_recipients} onChange={(e) => setF({ ...f, test_recipients: e.target.value })} />
      <span className="faint">Sandbox sends go only to test recipients.</span>
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={!f.external_id}
        onClick={async () => {
          const body = {
            kind: f.kind,
            external_id: f.external_id,
            display_name: f.display_name || undefined,
            credential_id: f.credential_id || undefined,
            test_recipients: f.test_recipients.split(",").map((s) => s.trim()).filter(Boolean),
          };
          if (await run(() => post(b(brandId, "/channels"), body), "Saved")) {
            onDone();
            onClose();
          }
        }}
      >
        Save
      </Button>
      <Chip>Changes are audited</Chip>
    </Drawer>
  );
}
