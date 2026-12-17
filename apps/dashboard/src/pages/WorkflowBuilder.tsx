import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Braces,
  CheckCircle2,
  Copy,
  History,
  ListOrdered,
  PauseCircle,
  Play,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { b, get, isApprovalPending, patch, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Confirm, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";
import { FlowDiagram, customNodes, fmtDuration } from "./wf.tsx";

type Step = Record<string, any> & { type: string };
interface Def {
  trigger: { type: "manual" } | { type: "cron"; cron: string } | { type: "event"; event: string };
  inputs: Record<string, string>;
  config: Record<string, unknown>;
  steps: Step[];
}
interface Palette {
  apis: { key: string; method: string; path: string }[];
  events: string[];
  subworkflows: { id: string; name: string }[];
  step_types: string[];
  condition_ops: string[];
}

const TEMPLATES: { key: string; label: string; name: string; def: Def }[] = [
  {
    key: "blank",
    label: "Blank",
    name: "New workflow",
    def: { trigger: { type: "manual" }, inputs: {}, config: {}, steps: [{ type: "call", api: "analytics", query: { days: 7 }, label: "Last 7 days" }] },
  },
  {
    key: "daily",
    label: "Daily report",
    name: "Daily summary",
    def: {
      trigger: { type: "cron", cron: "30 3 * * *" },
      inputs: {},
      config: {},
      steps: [
        { type: "call", api: "analytics", query: { days: 1 }, label: "Yesterday's numbers" },
        { type: "call", api: "escalationsList", query: { status: "open" }, label: "Open escalations" },
      ],
    },
  },
  {
    key: "lead",
    label: "New lead review",
    name: "New lead review",
    def: {
      trigger: { type: "event", event: "lead.created" },
      inputs: {},
      config: { wait_minutes: 30 },
      steps: [
        { type: "wait", seconds: 1800, label: "Give the lead time to reply" },
        { type: "approval", label: "Review the new lead" },
        { type: "set", var: "reviewed", value: true },
      ],
    },
  },
];

const NEW_STEP: Record<string, Step> = {
  call: { type: "call", api: "analytics", label: "" },
  sub: { type: "sub", workflow: "SW-001", label: "" },
  wait: { type: "wait", seconds: 3600, label: "" },
  approval: { type: "approval", label: "Approve" },
  set: { type: "set", var: "flag", value: true },
  stop: { type: "stop", status: "succeeded", reason: "Done" },
};
const INPUT_TYPES = ["string", "number", "integer", "boolean", "uuid", "date-time", "object", "array"];

/** Drops empty optional fields so the definition stays minimal (the API rejects unknown keys, not empty ones). */
function clean(def: Def): Def {
  const steps = def.steps.map((s) => {
    const o: Step = { type: s.type };
    for (const [k, v] of Object.entries(s)) {
      if (k === "type" || v === undefined || v === "" || v === null) continue;
      if (k === "params" && !(v as any)?.id) continue;
      if ((k === "query" || k === "args") && typeof v === "object" && !Object.keys(v as object).length) continue;
      o[k] = v;
    }
    if (s.type === "approval") o.label = s.label || "Approve";
    return o;
  });
  return { ...def, steps };
}

export function WorkflowBuilderPage() {
  const { id } = useParams();
  const isNew = !id || id === "new";
  const brandId = useBrand();
  const { role } = useSession();
  const nav = useNavigate();
  const writer = can(role, "write");
  const { run, busy } = useAction();
  const palette = useLoad(() => get<Palette>("/v1/workflow-builder/palette"), []);
  const wf = useLoad(!isNew && brandId ? () => get<any>(b(brandId, `/custom-workflows/${id}`)) : null, [brandId, id]);
  const runs = useLoad(!isNew && brandId ? () => get<{ items: any[] }>(b(brandId, `/workflow-runs?workflow_id=${id}&limit=10`)) : null, [brandId, id]);

  const [name, setName] = useState(TEMPLATES[0]!.name);
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("custom");
  const [tags, setTags] = useState("");
  const [def, setDef] = useState<Def>(TEMPLATES[0]!.def);
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<"steps" | "json">("steps");
  const [jsonText, setJsonText] = useState<string | null>(null);
  const [check, setCheck] = useState<{ valid: boolean; errors?: { path: string; message: string }[] } | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);

  // Load the saved workflow into the editor.
  useEffect(() => {
    const w = wf.data;
    if (!w) return;
    setName(w.name);
    setDescription(w.description ?? "");
    setCategory(w.category ?? "custom");
    setTags((w.tags ?? []).join(", "));
    setDef({ inputs: {}, config: {}, ...w.definition });
    setJsonText(null);
    setCheck(null);
  }, [wf.data]);

  const cleaned = useMemo(() => clean(def), [def]);
  // Validate as the person edits (debounced).
  useEffect(() => {
    const t = setTimeout(() => {
      post<{ valid: boolean; errors?: { path: string; message: string }[] }>("/v1/workflow-builder/validate", { definition: cleaned })
        .then(setCheck)
        .catch(() => setCheck(null));
    }, 400);
    return () => clearTimeout(t);
  }, [cleaned]);

  const w = wf.data;
  const archived = w?.status === "archived";
  const setStep = (i: number, s: Step) => setDef({ ...def, steps: def.steps.map((x, j) => (j === i ? s : x)) });
  const move = (i: number, d: -1 | 1) => {
    const steps = [...def.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(i + d, 0, s!);
    setDef({ ...def, steps });
  };
  const meta = { name, description, category, tags: tags.split(",").map((t) => t.trim()).filter(Boolean) };

  const save = async () => {
    if (isNew) {
      const r = await run(() => post<any>(b(brandId, "/custom-workflows"), { ...meta, definition: cleaned }), "Created as draft");
      if (r?.id) nav(`/workflows/${r.id}`, { replace: true });
    } else {
      const r = await run(() => patch<any>(b(brandId, `/custom-workflows/${id}`), { ...meta, definition: cleaned, change_note: note || undefined }), "Saved");
      if (r) {
        setNote("");
        wf.reload();
      }
    }
  };

  return (
    <div className="page">
      <div className="row">
        <Link to="/workflows" className="icon-btn" aria-label="Back to workflows" data-tip="Workflows">
          <ArrowLeft size={18} aria-hidden />
        </Link>
        <h1 style={{ flex: 1 }}>
          {isNew ? "New workflow" : <span className="mono faint" style={{ fontSize: "0.8em" }}>{id}</span>} {!isNew && name}
        </h1>
        {w && <Status value={w.status} />}
        {w && <Chip>v{w.current_version}</Chip>}
        {w?.has_unapproved_changes && <Chip tone="warn">changes not enabled</Chip>}
        {!isNew && <IconButton icon={History} label="Versions" onClick={() => setVersionsOpen(true)} />}
        {!isNew && writer && <IconButton icon={Copy} label="Duplicate" disabled={busy} onClick={async () => {
          const r = await run(() => post<any>(b(brandId, `/custom-workflows/${id}/duplicate`), {}), "Duplicated");
          if (r?.id) nav(`/workflows/${r.id}`);
        }} />}
        {!isNew && writer && !archived && <IconButton icon={Archive} label="Archive" variant="danger" disabled={busy} onClick={() => setConfirmArchive(true)} />}
      </div>

      <LoadState loading={!isNew && wf.loading && !w} error={wf.error}>
        <div className="split builder">
          <div className="grid" style={{ alignContent: "start" }}>
            {isNew && (
              <Seg
                label="Template"
                value={TEMPLATES.find((t) => t.name === name && JSON.stringify(t.def) === JSON.stringify(def))?.key ?? ("" as string)}
                onChange={(k) => {
                  const t = TEMPLATES.find((x) => x.key === k)!;
                  setName(t.name);
                  setDef(t.def);
                }}
                options={TEMPLATES.map((t) => ({ value: t.key, label: t.label }))}
              />
            )}
            <Card flat>
              <div className="grid cols-2">
                <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} disabled={archived} />
                <Field label="Category" value={category} onChange={(e) => setCategory(e.target.value.toLowerCase())} disabled={archived} />
              </div>
              <Field label="Description" value={description} onChange={(e) => setDescription(e.target.value)} disabled={archived} />
              <Field label="Tags (comma separated)" value={tags} onChange={(e) => setTags(e.target.value)} disabled={archived} />
            </Card>

            <Card flat>
              <div className="row">
                <Seg
                  label="Trigger"
                  value={def.trigger.type}
                  onChange={(t) =>
                    setDef({ ...def, trigger: t === "cron" ? { type: "cron", cron: "0 4 * * 1" } : t === "event" ? { type: "event", event: palette.data?.events[0] ?? "lead.created" } : { type: "manual" } })
                  }
                  options={[
                    { value: "manual", label: "Manual" },
                    { value: "cron", label: "Schedule" },
                    { value: "event", label: "Event" },
                  ]}
                />
                {def.trigger.type === "cron" && (
                  <Field label="Cron (UTC, 5 fields)" compact className="mono" value={def.trigger.cron} onChange={(e) => setDef({ ...def, trigger: { type: "cron", cron: e.target.value } })} />
                )}
                {def.trigger.type === "event" && (
                  <Select label="Event" compact value={def.trigger.event} onChange={(e) => setDef({ ...def, trigger: { type: "event", event: e.target.value } })} options={palette.data?.events ?? [def.trigger.event]} />
                )}
              </div>
              <Inputs value={def.inputs} onChange={(inputs) => setDef({ ...def, inputs })} />
              <JsonField label="Config (JSON)" value={def.config} rows={3} onChange={(config) => setDef({ ...def, config: (config ?? {}) as Record<string, unknown> })} />
            </Card>

            <div className="row">
              <Seg
                label="Editor"
                value={mode}
                onChange={(m) => {
                  setMode(m);
                  setJsonText(null);
                }}
                options={[
                  { value: "steps", label: "Steps", icon: ListOrdered },
                  { value: "json", label: "JSON", icon: Braces },
                ]}
              />
              <span className="grow" />
              {mode === "steps" && (
                <Select
                  label="Add step"
                  compact
                  value=""
                  onChange={(e) => e.target.value && setDef({ ...def, steps: [...def.steps, { ...NEW_STEP[e.target.value]! }] })}
                  options={[{ value: "", label: "Add step…" }, ...Object.keys(NEW_STEP).map((k) => ({ value: k, label: k }))]}
                />
              )}
            </div>

            {mode === "json" ? (
              <TextArea
                label="Definition"
                rows={22}
                className="mono"
                value={jsonText ?? JSON.stringify(cleaned, null, 2)}
                onChange={(e) => {
                  setJsonText(e.target.value);
                  try {
                    const d = JSON.parse(e.target.value);
                    if (d && typeof d === "object" && Array.isArray(d.steps)) setDef({ inputs: {}, config: {}, ...d });
                  } catch {
                    /* keep typing */
                  }
                }}
              />
            ) : (
              <div className="steps grid">
                {def.steps.map((s, i) => (
                  <StepEditor
                    key={i}
                    index={i}
                    step={s}
                    palette={palette.data}
                    onChange={(x) => setStep(i, x)}
                    onRemove={def.steps.length > 1 ? () => setDef({ ...def, steps: def.steps.filter((_, j) => j !== i) }) : undefined}
                    onUp={i > 0 ? () => move(i, -1) : undefined}
                    onDown={i < def.steps.length - 1 ? () => move(i, 1) : undefined}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="grid" style={{ alignContent: "start" }}>
            <Card title="Diagram" flat>
              <FlowDiagram nodes={customNodes(cleaned)} />
            </Card>
            <Card flat>
              {check === null ? (
                <span className="faint">Checking…</span>
              ) : check.valid ? (
                <div className="row">
                  <Chip tone="ok" icon={CheckCircle2}>
                    Valid
                  </Chip>
                </div>
              ) : (
                <div className="grid" style={{ gap: 6 }}>
                  <div className="row">
                    <Chip tone="danger" icon={TriangleAlert}>
                      {check.errors?.length ?? 0} issue{check.errors?.length === 1 ? "" : "s"}
                    </Chip>
                  </div>
                  {check.errors?.map((e, i) => (
                    <div key={i} className="faint">
                      <span className="mono">{e.path || "definition"}</span> · {e.message}
                    </div>
                  ))}
                </div>
              )}
              {w?.sensitive_steps?.length > 0 && (
                <div className="row">
                  <ShieldCheck size={14} color="var(--warn)" aria-hidden />
                  <span className="faint">Each of these still asks for approval when it runs: {w.sensitive_steps.join(", ")}</span>
                </div>
              )}
              {w?.integrations && (
                <div className="row" style={{ gap: 6 }}>
                  {w.integrations.map((x: string) => (
                    <Chip key={x}>{x}</Chip>
                  ))}
                </div>
              )}
              {!isNew && !archived && <Field label="Change note" value={note} onChange={(e) => setNote(e.target.value)} />}
              {writer && !archived && (
                <div className="row end">
                  <Button variant="primary" icon={Save} busy={busy} disabled={!check?.valid || !name.trim()} onClick={save}>
                    {isNew ? "Create draft" : "Save"}
                  </Button>
                </div>
              )}
            </Card>
            {w && !archived && writer && (
              <Card flat>
                <div className="row">
                  {w.status === "enabled" && !w.has_unapproved_changes ? (
                    <Button icon={PauseCircle} busy={busy} onClick={async () => (await run(() => post(b(brandId, `/custom-workflows/${id}/disable`), {}), "Disabled")) && wf.reload()}>
                      Disable
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      icon={ShieldCheck}
                      busy={busy}
                      disabled={w.status === "pending_approval" && !w.has_unapproved_changes}
                      onClick={async () => {
                        const r = await run(() => post(b(brandId, `/custom-workflows/${id}/enable`), {}), "Enabled");
                        if (r) wf.reload();
                        if (isApprovalPending(r)) runs.reload();
                      }}
                    >
                      {w.status === "pending_approval" ? "Awaiting approval" : "Enable"}
                    </Button>
                  )}
                  {w.status === "enabled" && w.definition?.trigger?.type === "manual" && (
                    <Button icon={Play} busy={busy} onClick={() => setRunOpen(true)}>
                      Run
                    </Button>
                  )}
                  {w.status === "enabled" && w.definition?.trigger?.type !== "manual" && (
                    <Button icon={Play} busy={busy} onClick={() => setRunOpen(true)}>
                      Run now
                    </Button>
                  )}
                </div>
                <span className="faint">Enabling needs another person's approval unless you are the superadmin.</span>
              </Card>
            )}
            {!isNew && (
              <Card title="Recent runs" flat actions={<Link to={`/runs?workflow=${id}`} className="faint">All</Link>}>
                <LoadState loading={runs.loading} error={runs.error}>
                  {runs.data?.items.length ? (
                    <div className="list">
                      {runs.data.items.map((r) => (
                        <Link key={r.id} to={`/runs?open=${r.id}`} className="item" style={{ color: "inherit", textDecoration: "none" }}>
                          <Status value={r.status} />
                          <span className="grow faint">{fmtDate(r.started_at ?? r.created_at)}</span>
                          <span className="faint">v{r.workflow_version ?? "—"}</span>
                          <span className="faint">{r.finished_at ? fmtDuration(new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : ""}</span>
                        </Link>
                      ))}
                    </div>
                  ) : (
                    <Empty icon={Play} text="No runs" />
                  )}
                </LoadState>
              </Card>
            )}
          </div>
        </div>
      </LoadState>

      {w && <Versions open={versionsOpen} onClose={() => setVersionsOpen(false)} brandId={brandId} w={w} onLoad={(d) => (setDef({ inputs: {}, config: {}, ...d }), setVersionsOpen(false))} />}
      {w && <RunDrawer open={runOpen} onClose={() => setRunOpen(false)} brandId={brandId} w={w} onDone={() => (setRunOpen(false), runs.reload())} />}
      <Confirm
        open={confirmArchive}
        title="Archive this workflow?"
        body="It stops running and is hidden. Its versions and run history are kept."
        confirm="Archive"
        tone="danger"
        onCancel={() => setConfirmArchive(false)}
        onConfirm={async () => {
          setConfirmArchive(false);
          if (await run(() => post(b(brandId, `/custom-workflows/${id}/archive`), {}), "Archived")) wf.reload();
        }}
      />
    </div>
  );
}

function Inputs({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const rows = Object.entries(value);
  const set = (entries: [string, string][]) => onChange(Object.fromEntries(entries));
  return (
    <div className="grid" style={{ gap: 8 }}>
      {rows.map(([k, t], i) => {
        const req = t.endsWith("!");
        const base = t.replace(/!$/, "");
        return (
          <div className="row" key={i}>
            <Field label="Input" compact className="mono" value={k} onChange={(e) => set(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
            <Select label="Type" compact value={base} onChange={(e) => set(rows.map((r, j) => (j === i ? [r[0], e.target.value + (req ? "!" : "")] : r)))} options={INPUT_TYPES} />
            <Switch label="Required" checked={req} onChange={(v) => set(rows.map((r, j) => (j === i ? [r[0], base + (v ? "!" : "")] : r)))} />
            <IconButton icon={Trash2} label="Remove input" onClick={() => set(rows.filter((_, j) => j !== i))} />
          </div>
        );
      })}
      <div>
        <Button icon={Plus} onClick={() => set([...rows, [`input${rows.length + 1}`, "string"]])}>
          Input
        </Button>
      </div>
    </div>
  );
}

/** A JSON text box that only reports values that parse. */
function JsonField({ label, value, onChange, rows = 3 }: { label: string; value: unknown; onChange: (v: unknown) => void; rows?: number }) {
  const [text, setText] = useState<string | null>(null);
  const [bad, setBad] = useState(false);
  useEffect(() => {
    setText(null);
    setBad(false);
  }, [JSON.stringify(value)]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = text ?? (value === undefined ? "" : JSON.stringify(value, null, rows > 3 ? 2 : 0));
  return (
    <div>
      <TextArea
        label={label}
        rows={rows}
        className="mono"
        value={shown}
        onChange={(e) => {
          setText(e.target.value);
          if (!e.target.value.trim()) {
            setBad(false);
            onChange(undefined);
            return;
          }
          try {
            const v = JSON.parse(e.target.value);
            setBad(false);
            onChange(v);
          } catch {
            setBad(true);
          }
        }}
      />
      {bad && <span style={{ color: "var(--danger)", fontSize: 12 }}>Invalid JSON</span>}
    </div>
  );
}

function StepEditor({
  index,
  step: s,
  palette,
  onChange,
  onRemove,
  onUp,
  onDown,
}: {
  index: number;
  step: Step;
  palette?: Palette;
  onChange: (s: Step) => void;
  onRemove?: () => void;
  onUp?: () => void;
  onDown?: () => void;
}) {
  const set = (k: string, v: unknown) => onChange({ ...s, [k]: v });
  const api = palette?.apis.find((a) => a.key === s.api);
  return (
    <div className="step">
      <div className="row">
        <Chip>{index + 1}</Chip>
        <Select label="Type" compact value={s.type} onChange={(e) => onChange({ ...NEW_STEP[e.target.value]! })} options={Object.keys(NEW_STEP)} />
        {s.type !== "approval" && <Field label="Label" compact value={s.label ?? ""} onChange={(e) => set("label", e.target.value)} />}
        <span className="grow" />
        {onUp && <IconButton icon={ArrowUp} label="Move up" onClick={onUp} />}
        {onDown && <IconButton icon={ArrowDown} label="Move down" onClick={onDown} />}
        {onRemove && <IconButton icon={Trash2} label="Remove step" variant="danger" onClick={onRemove} />}
      </div>
      {s.type === "call" && (
        <>
          <Select
            label="API"
            value={s.api}
            onChange={(e) => set("api", e.target.value)}
            options={(palette?.apis ?? [{ key: s.api, method: "", path: "" }]).map((a) => ({ value: a.key, label: `${a.key} · ${a.method} ${a.path.replace("/v1/brands/{brandId}", "")}` }))}
          />
          {api?.path.includes("{id}") && <Field label="id (or {{template}})" className="mono" value={s.params?.id ?? ""} onChange={(e) => set("params", { id: e.target.value })} />}
          <JsonField label="Query (JSON)" value={s.query} onChange={(v) => set("query", v)} rows={2} />
          {api && api.method !== "GET" && <JsonField label="Body (JSON)" value={s.body} onChange={(v) => set("body", v)} rows={4} />}
        </>
      )}
      {s.type === "sub" && (
        <>
          <Select label="Sub-workflow" value={s.workflow} onChange={(e) => set("workflow", e.target.value)} options={(palette?.subworkflows ?? [{ id: s.workflow, name: "" }]).map((w) => ({ value: w.id, label: `${w.id} · ${w.name}` }))} />
          <JsonField label="Arguments (JSON)" value={s.args} onChange={(v) => set("args", v)} rows={2} />
        </>
      )}
      {s.type === "wait" && <Field label="Seconds" type="number" min={1} value={s.seconds ?? 60} onChange={(e) => set("seconds", Math.max(1, Number(e.target.value) || 1))} />}
      {s.type === "approval" && <Field label="What needs approving" value={s.label ?? ""} onChange={(e) => set("label", e.target.value)} />}
      {s.type === "set" && (
        <div className="grid cols-2">
          <Field label="Variable" className="mono" value={s.var ?? ""} onChange={(e) => set("var", e.target.value)} />
          <JsonField label="Value (JSON)" value={s.value} onChange={(v) => set("value", v ?? null)} rows={1} />
        </div>
      )}
      {s.type === "stop" && (
        <div className="grid cols-2">
          <Select label="Result" value={s.status} onChange={(e) => set("status", e.target.value)} options={["succeeded", "blocked"]} />
          <Field label="Reason" value={s.reason ?? ""} onChange={(e) => set("reason", e.target.value)} />
        </div>
      )}
      {s.type !== "approval" && (
        <>
          <Switch label="Only if…" checked={!!s.when} onChange={(v) => set("when", v ? { path: "input.x", op: "exists" } : undefined)} />
          {s.when && (
            <div className="row">
              <Field label="Path" compact className="mono" value={s.when.path} onChange={(e) => set("when", { ...s.when, path: e.target.value })} />
              <Select label="Op" compact value={s.when.op} onChange={(e) => set("when", { ...s.when, op: e.target.value })} options={palette?.condition_ops ?? [s.when.op]} />
              {!["exists", "not_exists"].includes(s.when.op) && <JsonField label="Value" value={s.when.value} onChange={(v) => set("when", { ...s.when, value: v })} rows={1} />}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Versions({ open, onClose, brandId, w, onLoad }: { open: boolean; onClose: () => void; brandId: string; w: any; onLoad: (d: any) => void }) {
  const [sel, setSel] = useState<number | null>(null);
  const v = useLoad(open && sel ? () => get<any>(b(brandId, `/custom-workflows/${w.id}/versions/${sel}`)) : null, [open, sel, brandId, w.id]);
  return (
    <Drawer open={open} onClose={onClose} title="Versions">
      <div className="list">
        {(w.versions ?? []).map((x: any) => (
          <button key={x.version} type="button" className={`item click ${sel === x.version ? "active" : ""}`} onClick={() => setSel(x.version)} style={{ textAlign: "left", font: "inherit", color: "inherit", border: 0 }}>
            <Chip tone={x.version === w.enabled_version ? "ok" : undefined}>v{x.version}</Chip>
            <div className="grow">
              <div>{x.change_note || x.name}</div>
              <div className="faint">
                {fmtDate(x.created_at)} · {x.created_via}
                {x.created_by ? ` · ${String(x.created_by).slice(0, 40)}` : ""}
              </div>
            </div>
            {x.version === w.current_version && <Chip>current</Chip>}
          </button>
        ))}
      </div>
      {sel && (
        <LoadState loading={v.loading} error={v.error}>
          {v.data && (
            <>
              <FlowDiagram nodes={customNodes(v.data.definition)} />
              <pre className="json">{JSON.stringify(v.data.definition, null, 2)}</pre>
              {w.status !== "archived" && (
                <Button icon={History} onClick={() => onLoad(v.data.definition)}>
                  Load into editor
                </Button>
              )}
            </>
          )}
        </LoadState>
      )}
    </Drawer>
  );
}

function RunDrawer({ open, onClose, brandId, w, onDone }: { open: boolean; onClose: () => void; brandId: string; w: any; onDone: () => void }) {
  const { run, busy } = useAction();
  const inputs: Record<string, string> = w.definition?.inputs ?? {};
  const [input, setInput] = useState<unknown>(Object.fromEntries(Object.keys(inputs).map((k) => [k, ""])));
  return (
    <Drawer open={open} onClose={onClose} title={`Run ${w.id}`}>
      <span className="faint">Runs the enabled version (v{w.enabled_version ?? "—"}). Sensitive steps still ask for approval.</span>
      <JsonField label="Input (JSON)" value={input} onChange={setInput} rows={6} />
      <Button variant="primary" icon={Play} busy={busy} onClick={async () => (await run(() => post(b(brandId, `/custom-workflows/${w.id}/run`), { input: input ?? {} }), "Run queued")) && onDone()}>
        Run
      </Button>
    </Drawer>
  );
}
