import { AlertTriangle, BookOpen, Clock3, FlaskConical, KeyRound, Link2, ListChecks, Plug, Plus, Rocket, SlidersHorizontal, Trash2, Unplug, Webhook, Workflow } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { b, del, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { ConnectorSettings, DIRECT } from "./DirectConnector.tsx";
import { Button, Card, Chip, Confirm, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, Status, fmtDate, useAction, useLoad, useToast } from "../ui.tsx";

const CRED_PROVIDERS = ["whatsapp", "meta_app", "meta_marketing", "anthropic", "smtp", "hostinger_email", "telegram", "custom_webhook", "website_api", "razorpay", "stripe", "sms", "custom"];
const CHANNEL_KINDS = ["waba", "whatsapp_phone", "facebook_page", "instagram_account", "ad_account", "lead_form"];
const WEBHOOK_TESTABLE = ["whatsapp", "meta_graph"];
const STATES = ["not_configured", "pending", "connected", "verified", "expired", "error", "disabled"] as const;
const TONE: Record<string, string> = { verified: "ok", connected: "info", pending: "warn", expired: "danger", error: "danger" };
const LABEL: Record<string, string> = {
  not_configured: "Not configured", pending: "Pending", connected: "Connected", verified: "Verified", expired: "Expired", error: "Error", disabled: "Disabled",
};

interface Center {
  counts: Record<string, number>;
  items: any[];
}

function StateChip({ value }: { value: string }) {
  return (
    <span className="chip" style={TONE[value] ? { background: `var(--${TONE[value]}-soft)`, color: `var(--${TONE[value]})` } : undefined}>
      <span className={`dot ${TONE[value] ?? ""}`} aria-hidden />
      {LABEL[value] ?? value}
    </span>
  );
}

/** Integration center: every connector with honest status, tests, webhooks, scopes, token expiry and dependent workflows. */
export function IntegrationsPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const admin = can(role, "admin");
  const { run, busy } = useAction();
  const [view, setView] = useState<"all" | "available" | "pending">("all");
  const [state, setState] = useState("");
  const [detail, setDetail] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<string | null>(null);
  const [hookResult, setHookResult] = useState<any>(null);
  const [addCred, setAddCred] = useState(false);
  const [addChan, setAddChan] = useState(false);
  const [settings, setSettings] = useState<string | null>(null);
  const center = useLoad(brandId ? () => get<Center>(b(brandId, "/integration-center")) : null, [brandId]);
  const creds = useLoad(admin ? () => get<{ items: any[] }>(b(brandId, "/credentials")) : null, [brandId, admin]);
  const chans = useLoad(() => get<{ items: any[] }>(b(brandId, "/channels")), [brandId]);
  const items = (center.data?.items ?? []).filter((i) => (view === "all" || (view === "available" ? i.implemented : !i.implemented)) && (!state || i.status === state));
  const open = center.data?.items.find((i) => i.key === detail);
  const reloadAll = () => (center.reload(), creds.reload(), chans.reload());
  // Back from Google/LinkedIn sign-in (GET /oauth/connectors/callback redirects here).
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  useEffect(() => {
    const ok = params.get("connected");
    const err = params.get("oauth_error");
    if (!ok && !err) return;
    toast(ok ? `Account connected to ${ok}. Run a test to verify it.` : `Not connected: ${err}`, ok ? "ok" : "danger");
    setParams({}, { replace: true });
    if (ok) setSettings(ok);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      <div className="counters">
        {STATES.map((s) => (
          <button key={s} type="button" className={`counter ${state === s ? "on" : ""}`} aria-pressed={state === s} onClick={() => setState(state === s ? "" : s)}>
            <span className="v">{center.data?.counts[s] ?? "—"}</span>
            <span className="k">
              <span className={`dot ${TONE[s] ?? ""}`} aria-hidden />
              {LABEL[s]}
            </span>
          </button>
        ))}
      </div>
      <div className="row">
        <Seg
          label="Show"
          value={view}
          onChange={setView}
          options={[
            { value: "all", label: "All" },
            { value: "available", label: "Available", icon: Plug },
            { value: "pending", label: "Pending", icon: Clock3 },
          ]}
        />
        <span className="faint" style={{ marginLeft: "auto" }}>
          Verified only after a real provider call succeeds.
        </span>
      </div>
      <LoadState loading={center.loading && !center.data} error={center.error}>
        <div className="cards">
          {items.map((i) => (
            <Card
              key={i.key}
              title={i.name}
              actions={<StateChip value={i.status} />}
            >
              <div className="faint">
                {i.category} · {i.auth}
                {i.mode && i.mode !== "disabled" ? ` · ${i.mode}` : ""}
              </div>
              {i.implemented ? (
                <>
                  <div className="row" style={{ gap: 6 }}>
                    <Chip icon={KeyRound}>{i.credentials.length}</Chip>
                    <Chip icon={Link2}>{i.channels.length}</Chip>
                    <Chip icon={Workflow}>{i.dependent_workflows.length}</Chip>
                    {i.token?.alert && (
                      <Chip tone="danger" icon={AlertTriangle}>
                        token {i.token.days_left < 0 ? "expired" : `${i.token.days_left}d`}
                      </Chip>
                    )}
                    {i.scopes?.missing?.length > 0 && <Chip tone="warn">{i.scopes.missing.length} scopes missing</Chip>}
                  </div>
                  <div className="faint">
                    {i.last_test ? `${i.last_test.ok ? "Test passed" : "Test failed"} ${fmtDate(i.last_test.at)}` : "Never tested"}
                    {i.last_test?.error ? ` · ${String(i.last_test.error).slice(0, 60)}` : ""}
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <IconButton icon={BookOpen} label="Details" onClick={() => setDetail(i.key)} />
                    {admin && (
                      <>
                        {DIRECT.includes(i.key) && <IconButton icon={SlidersHorizontal} label="Settings" onClick={() => setSettings(i.key)} />}
                        <IconButton icon={FlaskConical} label="Run real test" disabled={busy || !i.credentials.length} onClick={async () => (await run(() => post(b(brandId, `/integrations/${i.key}/test`)), "Test finished")) && center.reload()} />
                        {WEBHOOK_TESTABLE.includes(i.key) && (
                          <IconButton icon={Webhook} label="Webhook self-test" disabled={busy} onClick={async () => setHookResult(await run(() => post(b(brandId, `/integrations/${i.key}/webhook-test`)), "Self-test finished"))} />
                        )}
                        <IconButton
                          icon={Rocket}
                          label={i.raw?.status === "sandbox_verified" || i.raw?.status === "live_verified" ? "Request live" : "Activate sandbox"}
                          variant="accent"
                          disabled={busy || i.raw?.status === "not_configured" || !i.credentials.length}
                          onClick={async () =>
                            (await run(() => post(b(brandId, `/integrations/${i.key}/activate`), { state: i.raw?.status === "sandbox_verified" || i.raw?.status === "live_verified" ? "live" : "sandbox" }), "Done")) && center.reload()
                          }
                        />
                        {i.credentials.length > 0 && <IconButton icon={Unplug} label="Disconnect" variant="danger" disabled={busy} onClick={() => setDisconnect(i.key)} />}
                      </>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <span className="faint">Not built yet. Needs: {i.needs?.join(", ") || "—"}</span>
                  <IconButton icon={BookOpen} label="Details" onClick={() => setDetail(i.key)} />
                </>
              )}
            </Card>
          ))}
        </div>
        {!items.length && <Empty icon={Plug} text="None" />}
      </LoadState>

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
                    {admin && <IconButton icon={Trash2} label="Remove" variant="danger" disabled={busy} onClick={async () => (await run(() => del(b(brandId, `/channels/${c.id}`)), "Removed")) && reloadAll()} />}
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={Link2} text="None connected" />
            )}
          </LoadState>
        </Card>
      </div>

      <Drawer open={!!open} onClose={() => setDetail(null)} title={open?.name ?? ""}>
        {open && <ConnectorDetail c={open} />}
      </Drawer>
      <Drawer open={!!hookResult} onClose={() => setHookResult(null)} title="Webhook self-test">
        {hookResult && (
          <>
            <Chip tone={hookResult.ok ? "ok" : "danger"}>{hookResult.ok ? "All checks passed" : "Some checks failed"}</Chip>
            <span className="faint">{hookResult.scope}</span>
            <div className="list">
              {hookResult.checks?.map((c: any) => (
                <div className="item" key={c.name}>
                  <span className={`dot ${c.ok ? "ok" : "danger"}`} aria-hidden />
                  <span className="grow">{c.name}</span>
                  {c.detail && <span className="faint">{c.detail}</span>}
                </div>
              ))}
            </div>
          </>
        )}
      </Drawer>
      <Confirm
        open={!!disconnect}
        title="Disconnect?"
        body="Deletes this integration's stored credentials for the brand and turns it off. Workflows that need it will be blocked."
        confirm="Disconnect"
        tone="danger"
        onCancel={() => setDisconnect(null)}
        onConfirm={async () => {
          const k = disconnect!;
          setDisconnect(null);
          if (await run(() => post(b(brandId, `/integrations/${k}/disconnect`)), "Disconnected")) reloadAll();
        }}
      />
      <ConnectorSettings brandId={brandId} provider={settings} name={center.data?.items.find((i) => i.key === settings)?.name ?? ""} onClose={() => setSettings(null)} onSaved={center.reload} />
      <AddCredential brandId={brandId} open={addCred} onClose={() => setAddCred(false)} onDone={reloadAll} />
      <AddChannel brandId={brandId} creds={creds.data?.items ?? []} open={addChan} onClose={() => setAddChan(false)} onDone={reloadAll} />
    </div>
  );
}

function KV({ obj }: { obj?: Record<string, unknown> | null }) {
  if (!obj) return null;
  return (
    <div className="row" style={{ gap: 6 }}>
      {Object.entries(obj).map(([k, v]) => (
        <Chip key={k}>
          {k.replace(/_/g, " ")}: {v === null || v === undefined ? "—" : typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? fmtDate(v) : String(v)}
        </Chip>
      ))}
    </div>
  );
}

function ConnectorDetail({ c }: { c: any }) {
  return (
    <>
      <div className="row">
        <StateChip value={c.status} />
        {c.mode && <Status value={c.mode} />}
        {c.raw && <Status value={c.raw.status} />}
      </div>
      {c.capabilities?.length > 0 && (
        <div className="row" style={{ gap: 6 }}>
          {c.capabilities.map((x: string) => (
            <Chip key={x}>{x}</Chip>
          ))}
        </div>
      )}
      {c.sandbox && <span className="faint">Sandbox · {c.sandbox}</span>}
      {c.needs?.length > 0 && <span className="faint">Needs · {c.needs.join(", ")}</span>}
      {c.implemented && (
        <>
          <Card title="Credentials" icon={KeyRound} flat>
            {c.credentials.length ? (
              c.credentials.map((k: any) => (
                <div className="item" key={k.fingerprint}>
                  <span className="grow">{k.label}</span>
                  <span className="mono faint">{k.fingerprint}</span>
                  <Status value={k.environment} />
                </div>
              ))
            ) : (
              <span className="faint">None</span>
            )}
          </Card>
          <Card title="Scopes" flat>
            <div className="row" style={{ gap: 6 }}>
              {c.scopes.required.map((s: string) => (
                <Chip key={s} tone={!c.scopes.checked ? undefined : c.scopes.missing.includes(s) ? "danger" : "ok"}>
                  {s}
                </Chip>
              ))}
            </div>
            {!c.scopes.checked && <span className="faint">Checked on the next real test.</span>}
          </Card>
          {c.token?.expires_at && (
            <Card title="Token" flat>
              <Chip tone={c.token.alert ? "danger" : "ok"}>
                Expires {fmtDate(c.token.expires_at)} · {c.token.days_left}d
              </Chip>
            </Card>
          )}
          {c.webhooks && (
            <Card title="Webhooks" icon={Webhook} flat>
              {c.webhooks.callback_url ? (
                <>
                  <span className="mono">{c.webhooks.callback_url}</span>
                  <div className="row" style={{ gap: 6 }}>
                    {"inbound_enabled" in c.webhooks && <Chip tone={c.webhooks.inbound_enabled ? "ok" : undefined}>{c.webhooks.inbound_enabled ? "inbound on" : "inbound off"}</Chip>}
                    {"verify_token_configured" in c.webhooks && <Chip tone={c.webhooks.verify_token_configured ? "ok" : "warn"}>verify token</Chip>}
                    <Chip tone={c.webhooks.signature_secret_configured ? "ok" : "warn"}>signature secret</Chip>
                    {"events_24h" in c.webhooks && <Chip>24h: {c.webhooks.events_24h}</Chip>}
                    {c.webhooks.failed_24h > 0 && <Chip tone="danger">failed {c.webhooks.failed_24h}</Chip>}
                  </div>
                  {"last_event_at" in c.webhooks && <span className="faint">Last event {fmtDate(c.webhooks.last_event_at)}</span>}
                </>
              ) : (
                <span className="faint">{c.webhooks.note}</span>
              )}
            </Card>
          )}
          <Card title="Usage" flat>
            <KV obj={c.usage} />
            <KV obj={c.limits} />
          </Card>
          {c.channels.length > 0 && (
            <Card title="Assets" icon={Link2} flat>
              {c.channels.map((h: any) => (
                <div className="item" key={h.id}>
                  <span className={`dot ${h.health === "ok" ? "ok" : h.health ? "danger" : ""}`} aria-hidden />
                  <span className="grow">{h.display_name ?? h.external_id}</span>
                  <span className="faint">{h.kind}</span>
                </div>
              ))}
            </Card>
          )}
          <Card title="Dependent workflows" icon={Workflow} flat>
            {c.dependent_workflows.length ? (
              <div className="row" style={{ gap: 6 }}>
                {c.dependent_workflows.map((w: any) => (
                  <Link key={w.id} to={w.id.startsWith("CW-") ? `/workflows/${w.id}` : "/workflows"} style={{ textDecoration: "none" }}>
                    <Chip tone={w.enabled ? "ok" : undefined}>{w.id}</Chip>
                  </Link>
                ))}
              </div>
            ) : (
              <span className="faint">None</span>
            )}
          </Card>
        </>
      )}
      {c.docs && c.docs.startsWith("http") && (
        <a href={c.docs} target="_blank" rel="noreferrer" className="btn">
          <BookOpen size={16} aria-hidden />
          Provider docs
        </a>
      )}
    </>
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
