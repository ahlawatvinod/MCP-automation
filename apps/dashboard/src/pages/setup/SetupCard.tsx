import {
  Bot,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Clock,
  Copy,
  FlaskConical,
  Globe,
  Link2,
  Megaphone,
  RefreshCw,
  Scale,
  Settings2,
  ShieldCheck,
  Target,
  TriangleAlert,
  Unlink,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import { ApiError, post } from "../../api.ts";
import { Button, Card, Chip, Confirm, Drawer, Field, IconButton, Select, Switch, TextArea, fmtDate, useToast } from "../../ui.tsx";
import type { ActionId, ActionResult, SetupAction, SetupEntry, SetupError, SetupItemView, SetupState } from "./types.ts";

const STATE: Record<SetupState, { tone?: "ok" | "warn" | "danger" | "info" | "accent"; text: string; icon: LucideIcon }> = {
  not_started: { text: "Not started", icon: CircleDashed },
  in_progress: { tone: "info", text: "In progress", icon: Clock },
  connected: { tone: "accent", text: "Connected", icon: Link2 },
  verified: { tone: "ok", text: "Verified", icon: CircleCheck },
  pending_approval: { tone: "warn", text: "Awaiting approval", icon: Clock },
  error: { tone: "danger", text: "Error", icon: TriangleAlert },
  blocked: { tone: "warn", text: "Blocked", icon: TriangleAlert },
};

export function StateChip({ state }: { state: SetupState }) {
  const s = STATE[state] ?? STATE.not_started;
  return (
    <Chip tone={s.tone} icon={s.icon}>
      {s.text}
    </Chip>
  );
}

const ACTION_ICON: Record<ActionId, LucideIcon> = {
  connect: Link2,
  configure: Settings2,
  test: FlaskConical,
  refresh: RefreshCw,
  permissions: ShieldCheck,
  disconnect: Unlink,
};

export const GROUP_ICON: Record<string, LucideIcon> = {
  meta: Globe,
  whatsapp: Webhook,
  social: Megaphone,
  ads: Target,
  ai: Bot,
  claude: Bot,
  platform: Settings2,
  policy: Scale,
};

function Masked({ values }: { values?: Record<string, string> }) {
  const list = Object.entries(values ?? {});
  if (!list.length) return null;
  return (
    <div className="row" style={{ gap: 6 }}>
      {list.map(([k, v]) => (
        <span key={k} className="chip" title={k.replace(/_/g, " ")} style={{ whiteSpace: "normal", wordBreak: "break-all" }}>
          <span className="faint">{k.replace(/_/g, " ")}</span>
          <span className="mono">{v}</span>
        </span>
      ))}
    </div>
  );
}

function ErrorDetails({ error }: { error: SetupError }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card flat" style={{ padding: 10, gap: 6 }}>
      <div className="row">
        <TriangleAlert size={16} style={{ color: "var(--danger)" }} aria-hidden />
        <span className="mono" style={{ color: "var(--danger)" }}>
          {error.code}
        </span>
        <span className="grow" style={{ flex: 1 }} />
        <IconButton icon={open ? ChevronDown : ChevronRight} label={open ? "Hide error details" : "Show error details"} size={16} onClick={() => setOpen(!open)} aria-expanded={open} />
      </div>
      {open && (
        <>
          <div>{error.message}</div>
          {error.at && <span className="faint">{fmtDate(error.at)}</span>}
        </>
      )}
    </div>
  );
}

function Permissions({ p }: { p: { required: string[]; granted: string[]; missing: string[] } }) {
  return (
    <div className="row" style={{ gap: 6 }}>
      <Chip tone={p.missing.length ? "warn" : "ok"} icon={ShieldCheck}>
        {p.granted.length}/{p.required.length}
      </Chip>
      {p.missing.map((m) => (
        <Chip key={m} tone="danger">
          {m}
        </Chip>
      ))}
    </div>
  );
}

/** Values revealed once (webhook verify token, invite link): copy now, never shown again. */
function Reveal({ values, onClose }: { values: Record<string, string>; onClose: () => void }) {
  const toast = useToast();
  return (
    <>
      <div className="scrim" />
      <div className="dialog" role="alertdialog" aria-modal="true" aria-label="Shown once">
        <h2>Shown once</h2>
        {Object.entries(values).map(([k, v]) => (
          <div key={k} className="card flat" style={{ padding: 10, gap: 4 }}>
            <span className="faint">{k.replace(/_/g, " ")}</span>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <span className="mono" style={{ wordBreak: "break-all", flex: 1 }}>
                {v}
              </span>
              <IconButton icon={Copy} label="Copy" onClick={() => navigator.clipboard.writeText(v).then(() => toast("Copied", "ok"))} />
            </div>
          </div>
        ))}
        <div className="row end">
          <Button variant="primary" onClick={onClose} autoFocus>
            Done
          </Button>
        </div>
      </div>
    </>
  );
}

function ActionForm({ action, onSubmit, busy }: { action: SetupAction; onSubmit: (input: Record<string, unknown>) => void; busy: boolean }) {
  const initial: Record<string, unknown> = {};
  for (const f of action.fields ?? []) if (f.type !== "secret" && f.value !== undefined && f.value !== null) initial[f.name] = f.value;
  const [v, setV] = useState<Record<string, unknown>>(initial);
  const set = (k: string, x: unknown) => setV((o) => ({ ...o, [k]: x }));

  function submit(e: FormEvent) {
    e.preventDefault();
    const out: Record<string, unknown> = {};
    for (const f of action.fields ?? []) {
      const x = v[f.name];
      if (x === undefined || x === "") continue;
      out[f.name] = f.type === "number" ? Number(x) : x;
    }
    onSubmit(out);
  }

  return (
    <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {(action.fields ?? []).map((f) => {
        const val = v[f.name];
        if (f.type === "boolean") return <Switch key={f.name} label={f.label} checked={Boolean(val)} onChange={(x) => set(f.name, x)} />;
        if (f.type === "select")
          return <Select key={f.name} label={f.label} value={String(val ?? "")} onChange={(e) => set(f.name, e.target.value)} options={f.options ?? []} />;
        if (f.type === "textarea") return <TextArea key={f.name} label={f.label} rows={3} required={f.required} value={String(val ?? "")} onChange={(e) => set(f.name, e.target.value)} />;
        return (
          <Field
            key={f.name}
            label={f.label}
            required={f.required}
            type={f.type === "secret" ? "password" : f.type === "number" ? "number" : f.type === "email" ? "email" : f.type === "url" ? "url" : "text"}
            autoComplete={f.type === "secret" ? "new-password" : "off"}
            value={String(val ?? "")}
            onChange={(e) => set(f.name, e.target.value)}
          />
        );
      })}
      <div className="row end">
        {action.needs_approval && <Chip tone="warn">Needs approval</Chip>}
        <Button type="submit" variant="primary" icon={ACTION_ICON[action.id]} busy={busy}>
          {action.label}
        </Button>
      </div>
    </form>
  );
}

export function SetupCard({ item, base, onChanged }: { item: SetupItemView; base: string; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<{ action: SetupAction; entry?: SetupEntry } | null>(null);
  const [confirm, setConfirm] = useState<{ action: SetupAction; entry?: SetupEntry } | null>(null);
  const [reveal, setReveal] = useState<Record<string, string> | null>(null);
  const st = item.status;
  const cardActions = item.actions.filter((a) => !a.per_entry);
  const byId = Object.fromEntries(item.actions.map((a) => [a.id, a]));

  async function run(action: SetupAction, input: Record<string, unknown> = {}, entry?: SetupEntry) {
    setBusy(true);
    try {
      const r = await post<ActionResult>(`${base}/${item.id}/${action.id}`, { input, ...(entry ? { entryId: entry.id } : {}) });
      if (r.approval_required) toast("Sent for approval", "info");
      else toast(r.message, r.ok ? "ok" : "danger");
      if (r.detail?.shown_once) {
        const once = Object.fromEntries(Object.entries(r.detail).filter(([k, x]) => typeof x === "string" && (k === "verify_token" || k === "invite_url" || k === "callback_url")) as [string, string][]);
        setReveal(once);
      }
      setForm(null);
      onChanged();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : "Network error", e instanceof ApiError && e.isPolicy ? "warn" : "danger");
    } finally {
      setBusy(false);
    }
  }

  function start(action: SetupAction, entry?: SetupEntry) {
    if (action.fields?.length) setForm({ action, entry });
    else if (action.danger) setConfirm({ action, entry });
    else void run(action, {}, entry);
  }

  return (
    <Card
      title={item.title}
      icon={GROUP_ICON[item.group] ?? Settings2}
      actions={cardActions.map((a) => (
        <IconButton key={a.id} icon={ACTION_ICON[a.id]} label={a.label} variant={a.id === "connect" || a.id === "configure" ? "accent" : a.danger ? "danger" : undefined} disabled={busy} onClick={() => start(a)} />
      ))}
    >
      <div className="row" style={{ gap: 8, flexWrap: "nowrap", alignItems: "flex-start" }}>
        <StateChip state={st.state} />
        <span className="muted">{st.summary}</span>
      </div>
      <Masked values={st.masked} />
      {(st.last_test_at || st.last_sync_at) && (
        <div className="row faint" style={{ gap: 12 }}>
          {st.last_test_at && (
            <span className="row" style={{ gap: 4 }} title="Last test">
              <FlaskConical size={12} aria-label="Last test" /> {fmtDate(st.last_test_at)}
            </span>
          )}
          {st.last_sync_at && (
            <span className="row" style={{ gap: 4 }} title="Last sync">
              <RefreshCw size={12} aria-label="Last sync" /> {fmtDate(st.last_sync_at)}
            </span>
          )}
        </div>
      )}
      {st.permissions && <Permissions p={st.permissions} />}
      {st.error && !st.entries?.some((e) => e.error) && <ErrorDetails error={st.error} />}
      {!!st.entries?.length && (
        <div className="list">
          {st.entries.map((e) => (
            <div className="item" key={e.id} style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
              <div className="row" style={{ flexWrap: "nowrap" }}>
                <span className="title" style={{ flex: 1, minWidth: 0 }}>
                  {e.label}
                </span>
                <StateChip state={e.state} />
                {(e.actions ?? []).map((id) => {
                  const a = byId[id];
                  return a ? <IconButton key={id} icon={ACTION_ICON[id]} label={a.label} variant={a.danger ? "danger" : undefined} disabled={busy} onClick={() => start(a, e)} /> : null;
                })}
              </div>
              <Masked values={e.masked} />
              {e.last_sync_at && (
                <span className="row faint" style={{ gap: 4 }} title="Last sync">
                  <RefreshCw size={12} aria-label="Last sync" /> {fmtDate(e.last_sync_at)}
                </span>
              )}
              {e.error && <ErrorDetails error={e.error} />}
            </div>
          ))}
        </div>
      )}
      <Drawer open={!!form} onClose={() => setForm(null)} title={form ? `${item.title} · ${form.action.label}` : ""}>
        {form && <ActionForm key={`${form.action.id}:${form.entry?.id ?? ""}`} action={form.action} busy={busy} onSubmit={(input) => run(form.action, input, form.entry)} />}
      </Drawer>
      <Confirm
        open={!!confirm}
        title={confirm ? `${confirm.action.label}?` : ""}
        body={confirm?.entry?.label ?? item.title}
        confirm={confirm?.action.label ?? ""}
        tone="danger"
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          const c = confirm!;
          setConfirm(null);
          void run(c.action, {}, c.entry);
        }}
      />
      {reveal && <Reveal values={reveal} onClose={() => setReveal(null)} />}
    </Card>
  );
}
