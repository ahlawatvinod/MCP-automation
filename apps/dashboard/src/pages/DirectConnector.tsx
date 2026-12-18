import { Copy, History, Save, Send, Webhook } from "lucide-react";
import { useEffect, useState } from "react";
import { b, get, post, put } from "../api.ts";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Select, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

/** Connectors whose settings live in integrations.config (migration 0013). */
export const DIRECT = ["custom_webhook", "website_api", "smtp", "hostinger_email", "telegram"];
const SENDS: Record<string, "email" | "telegram_message" | "website_request"> = { smtp: "email", hostinger_email: "email", telegram: "telegram_message", website_api: "website_request" };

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
        {fields.map((f) =>
          f.kind === "bool" ? (
            <Switch key={f.key} label={f.label} checked={form[f.key] === true} onChange={(v) => setForm({ ...form, [f.key]: v })} />
          ) : f.kind === "select" ? (
            <Select key={f.key} label={f.label} value={String(form[f.key] ?? "")} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} options={["", ...(f.options ?? [])].map((o) => ({ value: o, label: o || "—" }))} />
          ) : (
            <Field key={f.key} label={f.label} type={f.kind === "number" ? "number" : "text"} value={String(form[f.key] ?? "")} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} />
          ),
        )}
        <span className="faint">The password, token or signing key is stored separately as a credential and never shown.</span>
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
  const [f, setF] = useState({ to: "", subject: "", text: "", method: "POST", path: "", body: "" });
  const { run, busy } = useAction();
  const request =
    kind === "email"
      ? { kind, to: f.to, subject: f.subject, text: f.text }
      : kind === "telegram_message"
        ? { kind, chat_id: f.to, text: f.text }
        : { kind, method: f.method, path: f.path, ...(f.body.trim() ? { body: safeJson(f.body) } : {}) };
  return (
    <Drawer open={open} onClose={onClose} title="Request a send">
      {kind === "website_request" ? (
        <>
          <Select label="Method" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })} options={["POST", "PUT", "PATCH", "DELETE"]} />
          <Field label="Path" value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} />
          <TextArea label="JSON body" rows={5} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
        </>
      ) : (
        <>
          <Field label={kind === "email" ? "To" : "Chat id"} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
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
