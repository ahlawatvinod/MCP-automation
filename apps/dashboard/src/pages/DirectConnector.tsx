import { Copy, History, LogIn, Save, Send, Webhook } from "lucide-react";
import { useEffect, useState } from "react";
import { b, get, post, put } from "../api.ts";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Select, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

/** Connectors whose settings live in integrations.config (migrations 0013 and 0014). */
export const DIRECT = ["custom_webhook", "website_api", "smtp", "hostinger_email", "telegram", "gmail", "google_calendar", "google_drive", "google_sheets", "google_analytics", "linkedin", "razorpay", "stripe", "sms"];
/** Connected by signing in at Google or LinkedIn, not with a pasted secret. */
export const OAUTH = ["gmail", "google_calendar", "google_drive", "google_sheets", "google_analytics", "linkedin"];
type Kind = "email" | "telegram_message" | "website_request" | "sms" | "calendar_event" | "linkedin_post" | "payment_link";
const SENDS: Record<string, Kind> = {
  smtp: "email",
  hostinger_email: "email",
  gmail: "email",
  telegram: "telegram_message",
  website_api: "website_request",
  sms: "sms",
  google_calendar: "calendar_event",
  linkedin: "linkedin_post",
  razorpay: "payment_link",
  stripe: "payment_link",
};

type FieldSpec = { key: string; label: string; kind: "text" | "number" | "list" | "bool" | "select"; options?: string[] };
const SMTP: FieldSpec[] = [
  { key: "host", label: "SMTP host", kind: "text" },
  { key: "port", label: "Port", kind: "number" },
  { key: "security", label: "Security", kind: "select", options: ["tls", "starttls"] },
  { key: "username", label: "Username", kind: "text" },
  { key: "from_address", label: "Sender address", kind: "text" },
  { key: "from_name", label: "Sender name", kind: "text" },
  { key: "test_recipients", label: "Test recipients (comma separated)", kind: "list" },
];
const FIELDS: Record<string, FieldSpec[]> = {
  smtp: SMTP,
  hostinger_email: SMTP.filter((f) => !["host", "port", "security"].includes(f.key)),
  telegram: [
    { key: "test_chat_ids", label: "Test chat ids (comma separated)", kind: "list" },
    { key: "inbound_enabled", label: "Accept updates", kind: "bool" },
  ],
  custom_webhook: [
    { key: "url", label: "Destination URL (https)", kind: "text" },
    { key: "daily_limit", label: "Daily limit", kind: "number" },
    { key: "inbound_enabled", label: "Accept signed inbound deliveries", kind: "bool" },
  ],
  website_api: [
    { key: "base_url", label: "Base URL (https)", kind: "text" },
    { key: "health_path", label: "Health path", kind: "text" },
    { key: "auth", label: "Key header", kind: "select", options: ["bearer", "x_api_key"] },
    { key: "allowed_paths", label: "Allowed paths (comma separated)", kind: "list" },
  ],
  gmail: [
    { key: "from_name", label: "Sender name", kind: "text" },
    { key: "test_recipients", label: "Test recipients (comma separated)", kind: "list" },
  ],
  google_calendar: [
    { key: "calendar_id", label: "Calendar ID", kind: "text" },
    { key: "test_recipients", label: "Test attendees (comma separated)", kind: "list" },
  ],
  google_drive: [{ key: "daily_limit", label: "Daily limit", kind: "number" }],
  google_sheets: [
    { key: "spreadsheet_id", label: "Spreadsheet ID", kind: "text" },
    { key: "sheet_name", label: "Tab name", kind: "text" },
    { key: "daily_limit", label: "Daily limit", kind: "number" },
  ],
  google_analytics: [{ key: "property_id", label: "GA4 property ID", kind: "text" }],
  linkedin: [{ key: "visibility", label: "Default visibility", kind: "select", options: ["CONNECTIONS", "PUBLIC"] }],
  razorpay: [
    { key: "key_id", label: "Key ID (rzp_test_…)", kind: "text" },
    { key: "currency", label: "Currency", kind: "text" },
    { key: "max_amount", label: "Max amount (paise)", kind: "number" },
    { key: "webhook_enabled", label: "Accept payment webhooks", kind: "bool" },
  ],
  stripe: [
    { key: "currency", label: "Currency", kind: "text" },
    { key: "max_amount", label: "Max amount (cents)", kind: "number" },
    { key: "webhook_enabled", label: "Accept payment webhooks", kind: "bool" },
  ],
  sms: [
    { key: "account_sid", label: "Account SID", kind: "text" },
    { key: "from", label: "Sender number (+…)", kind: "text" },
    { key: "messaging_service_sid", label: "Messaging service SID", kind: "text" },
    { key: "test_recipients", label: "Test numbers (comma separated)", kind: "list" },
  ],
};

function toForm(cfg: Record<string, unknown>, fields: FieldSpec[]): Record<string, string | boolean> {
  return Object.fromEntries(fields.map((f) => [f.key, f.kind === "bool" ? cfg[f.key] === true : f.kind === "list" ? ((cfg[f.key] as string[] | undefined) ?? []).join(", ") : cfg[f.key] == null ? "" : String(cfg[f.key])]));
}
function fromForm(form: Record<string, string | boolean>, fields: FieldSpec[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const v = form[f.key];
    if (f.kind === "bool") out[f.key] = v === true;
    else if (f.kind === "list") out[f.key] = String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (v === "" || v === undefined) continue;
    else out[f.key] = f.kind === "number" ? Number(v) : v;
  }
  return out;
}

export function ConnectorSettings({ brandId, provider, name, onClose, onSaved }: { brandId: string; provider: string | null; name: string; onClose: () => void; onSaved: () => void }) {
  const fields = provider ? FIELDS[provider] ?? [] : [];
  const cfg = useLoad(provider ? () => get(b(brandId, `/connectors/${provider}/config`)) : null, [brandId, provider]);
  const log = useLoad(provider ? () => get<{ items: any[] }>(b(brandId, `/connectors/deliveries?provider=${provider}&limit=10`)) : null, [brandId, provider]);
  const [form, setForm] = useState<Record<string, string | boolean>>({});
  const [send, setSend] = useState(false);
  const { run, busy } = useAction();
  useEffect(() => {
    if (cfg.data) setForm(toForm(cfg.data.config ?? {}, fields));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.data]);

  return (
    <Drawer open={!!provider} onClose={onClose} title={name}>
      <LoadState loading={cfg.loading && !cfg.data} error={cfg.error}>
        {cfg.data?.defaults && (
          <span className="faint">
            {cfg.data.defaults.host}:{cfg.data.defaults.port} · {cfg.data.defaults.security}
          </span>
        )}
        {provider && OAUTH.includes(provider) && (
          <div className="row">
            <span className="grow">
              {cfg.data?.config?.account || cfg.data?.config?.account_name ? (
                <Chip tone="info">{String(cfg.data.config.account ?? cfg.data.config.account_name)}</Chip>
              ) : (
                <Chip tone="warn">{cfg.data?.oauth?.app_ready ? "no account connected" : "platform OAuth app not set up"}</Chip>
              )}
            </span>
            <IconButton
              icon={LogIn}
              label={cfg.data?.oauth?.connected ? "Reconnect account" : "Connect account"}
              disabled={busy || !cfg.data?.oauth?.app_ready}
              onClick={async () => {
                const out = await run(() => post<{ url: string }>(b(brandId, `/connectors/${provider}/oauth/start`)));
                if (out?.url) window.location.assign(out.url);
              }}
            />
          </div>
        )}
        {fields.map((f) =>
          f.kind === "bool" ? (
            <Switch key={f.key} label={f.label} checked={form[f.key] === true} onChange={(v) => setForm({ ...form, [f.key]: v })} />
          ) : f.kind === "select" ? (
            <Select key={f.key} label={f.label} value={String(form[f.key] ?? "")} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} options={["", ...(f.options ?? [])].map((o) => ({ value: o, label: o || "—" }))} />
          ) : (
            <Field key={f.key} label={f.label} type={f.kind === "number" ? "number" : "text"} value={String(form[f.key] ?? "")} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
          ),
        )}
        <span className="faint">
          {provider && OAUTH.includes(provider)
            ? "The account's token is stored encrypted and never shown. Connected is not verified: run a test."
            : "The password, token or signing key is stored separately as a credential and never shown."}
        </span>
        <div className="row">
          <Button
            variant="primary"
            icon={Save}
            busy={busy}
            onClick={async () => {
              const out = await run(() => put(b(brandId, `/connectors/${provider}/config`), fromForm(form, fields)), "Saved");
              if (out) {
                cfg.reload();
                onSaved();
              }
            }}
          >
            Save
          </Button>
          {provider && SENDS[provider] && <IconButton icon={Send} label="Request a send" onClick={() => setSend(true)} />}
          {provider === "telegram" && (
            <IconButton icon={Webhook} label="Request webhook registration" disabled={busy} onClick={async () => (await run(() => post(b(brandId, "/connectors/telegram/webhook")), "Approval requested")) && log.reload()} />
          )}
        </div>
        {cfg.data?.inbound_url && (
          <Card title="Inbound URL" icon={Webhook} flat>
            <div className="row">
              <span className="mono grow" style={{ overflowWrap: "anywhere" }}>
                {cfg.data.inbound_url}
              </span>
              <IconButton icon={Copy} label="Copy URL" onClick={() => navigator.clipboard?.writeText(cfg.data.inbound_url)} />
            </div>
            {provider === "custom_webhook" && (
              <Chip tone={cfg.data.inbound_secret_configured ? "ok" : "warn"}>{cfg.data.inbound_secret_configured ? "inbound secret stored" : "store a credential with label inbound"}</Chip>
            )}
            {(provider === "razorpay" || provider === "stripe") && (
              <Chip tone={cfg.data.webhook_secret_configured ? "ok" : "warn"}>{cfg.data.webhook_secret_configured ? "webhook secret stored" : "store a credential with label webhook"}</Chip>
            )}
          </Card>
        )}
        <Card title="Deliveries" icon={History} flat>
          <LoadState loading={log.loading && !log.data} error={log.error}>
            {log.data?.items.length ? (
              <div className="list">
                {log.data.items.map((d) => (
                  <div className="item" key={d.id}>
                    <div className="grow">
                      <div className="title">
                        {d.kind} · {d.target || "—"}
                        {d.summary?.url || d.summary?.link ? (
                          <>
                            {" "}
                            ·{" "}
                            <a href={String(d.summary.url ?? d.summary.link)} target="_blank" rel="noreferrer noopener">
                              open
                            </a>
                          </>
                        ) : null}
                      </div>
                      <div className="faint">
                        {fmtDate(d.created_at)}
                        {d.error ? ` · ${String(d.error).slice(0, 80)}` : ""}
                      </div>
                    </div>
                    <Status value={d.status} />
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={History} text="None yet" />
            )}
          </LoadState>
        </Card>
      </LoadState>
      {provider && SENDS[provider] && <SendRequest brandId={brandId} provider={provider} open={send} onClose={() => setSend(false)} onDone={log.reload} />}
    </Drawer>
  );
}

function SendRequest({ brandId, provider, open, onClose, onDone }: { brandId: string; provider: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const kind = SENDS[provider]!;
  const [f, setF] = useState({ to: "", subject: "", text: "", method: "POST", path: "", body: "", start: "", end: "", amount: "", reference: "" });
  const { run, busy } = useAction();
  const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
  const iso = (local: string) => (local ? new Date(local).toISOString() : "");
  const request = (() => {
    switch (kind) {
      case "email":
        return { kind, to: f.to, subject: f.subject, text: f.text };
      case "telegram_message":
        return { kind, chat_id: f.to, text: f.text };
      case "sms":
        return { kind, to: f.to, text: f.text };
      case "calendar_event":
        return { kind, summary: f.subject, ...(f.text ? { description: f.text } : {}), start: iso(f.start), end: iso(f.end), attendees: list(f.to) };
      case "linkedin_post":
        return { kind, text: f.text };
      case "payment_link":
        return { kind, amount: Math.round(Number(f.amount) * 100), description: f.subject, ...(f.reference ? { reference_id: f.reference } : {}) };
      default:
        return { kind, method: f.method, path: f.path, ...(f.body.trim() ? { body: safeJson(f.body) } : {}) };
    }
  })();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Drawer open={open} onClose={onClose} title="Request a send">
      {kind === "website_request" ? (
        <>
          <Select label="Method" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} options={["POST", "PUT", "PATCH", "DELETE"]} />
          <Field label="Path" value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} />
          <TextArea label="JSON body" rows={5} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
        </>
      ) : kind === "calendar_event" ? (
        <>
          <Field label="Title" value={f.subject} onChange={set("subject")} />
          <Field label="Starts" type="datetime-local" value={f.start} onChange={set("start")} />
          <Field label="Ends" type="datetime-local" value={f.end} onChange={set("end")} />
          <Field label="Attendees (comma separated)" value={f.to} onChange={set("to")} />
          <TextArea label="Description" rows={3} value={f.text} onChange={set("text")} />
        </>
      ) : kind === "payment_link" ? (
        <>
          <Field label="Amount" type="number" inputMode="decimal" value={f.amount} onChange={set("amount")} />
          <Field label="Description" value={f.subject} onChange={set("subject")} />
          <Field label="Reference" value={f.reference} onChange={set("reference")} />
        </>
      ) : kind === "linkedin_post" ? (
        <TextArea label="Post" rows={6} value={f.text} onChange={set("text")} />
      ) : (
        <>
          <Field label={kind === "email" ? "To" : kind === "sms" ? "To (+…)" : "Chat id"} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
          {kind === "email" && <Field label="Subject" value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} />}
          <TextArea label="Message" rows={5} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} />
        </>
      )}
      <span className="faint">Someone else must approve. In sandbox only test recipients are allowed; in dry-run nothing leaves the platform.</span>
      <Button
        variant="primary"
        icon={Send}
        busy={busy}
        onClick={async () => {
          if (await run(() => post(b(brandId, `/connectors/${provider}/send`), { request }), "Approval requested")) {
            onDone();
            onClose();
          }
        }}
      >
        Request
      </Button>
    </Drawer>
  );
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
