import { Activity, CheckCircle2, CircleDashed, GitBranch, History, Layers, Loader2, PauseCircle, Play, Plus, RefreshCw, Save, Search, Settings2, ShieldCheck, Sparkles, Workflow, XCircle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { b, get, post, put } from "../api.ts";
import { useLive } from "../live.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Chip, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";
import { ACTIVITY_TONE, FlowDiagram, catalogNodes, fmtDuration, triggerText } from "./wf.tsx";

interface DashItem {
  id: string;
  kind: "workflow" | "subworkflow" | "custom";
  name: string;
  category: string;
  version: string;
  trigger: unknown;
  integrations: string[];
  requires_approval: boolean;
  status: string;
  activity: string | null;
  last_run_at: string | null;
  last_run_status: string | null;
  last_duration_ms: number | null;
  runs_7d: number;
  failures_7d: number;
  created_via: string | null;
  updated_at: string | null;
}
interface Dash {
  counts: { total: number; catalog: number; custom: number; by_status: Record<string, number>; by_activity: Record<string, number> };
  items: DashItem[];
}

const COUNTERS: { key: string; label: string; icon: LucideIcon; tone?: string }[] = [
  { key: "", label: "All", icon: Workflow },
  { key: "enabled", label: "Enabled", icon: CheckCircle2, tone: "ok" },
  { key: "pending_approval", label: "Pending approval", icon: ShieldCheck, tone: "warn" },
  { key: "draft", label: "Draft", icon: CircleDashed },
  { key: "disabled", label: "Disabled", icon: PauseCircle },
  { key: "running", label: "Running", icon: Loader2, tone: "info" },
  { key: "succeeded", label: "Successful", icon: CheckCircle2, tone: "ok" },
  { key: "failed", label: "Failed", icon: XCircle, tone: "danger" },
];
const INTEGRATIONS = ["internal", "whatsapp", "meta_graph", "meta_marketing", "anthropic"];

export function WorkflowsPage() {
  const brandId = useBrand();
  const { me, role } = useSession();
  const nav = useNavigate();
  const [kind, setKind] = useState<"all" | "catalog" | "custom">("all");
  const [status, setStatus] = useState("");
  const [category, setCategory] = useState("");
  const [integration, setIntegration] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const { run, busy } = useAction();
  const { counters, connected } = useLive(brandId);
  const dash = useLoad(brandId ? () => get<Dash>(b(brandId, "/workflow-dashboard")) : null, [brandId]);
  // Refresh when the live stream reports a change (runs started/finished, workflows created via MCP).
  useEffect(() => {
    if (counters?.changed_at) dash.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counters?.changed_at]);

  const all = dash.data?.items ?? [];
  const categories = useMemo(() => Array.from(new Set(all.map((w) => w.category).filter(Boolean))).sort(), [all]);
  const c = dash.data?.counts;
  const countOf = (k: string) => (!c ? "—" : k === "" ? c.total : (c.by_status[k] ?? c.by_activity[k] ?? 0));
  const needle = q.trim().toLowerCase();
  const items = all.filter(
    (w) =>
      (kind === "all" || (kind === "custom" ? w.kind === "custom" : w.kind !== "custom")) &&
      (!status || w.status === status || w.activity === status) &&
      (!category || w.category === category) &&
      (!integration || w.integrations.includes(integration)) &&
      (!needle || `${w.id} ${w.name} ${w.category}`.toLowerCase().includes(needle)),
  );

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Workflows</h1>
        <span className={`dot ${connected ? "ok pulse" : ""}`} title={connected ? "Live" : "Offline"} aria-label={connected ? "Live updates on" : "Live updates off"} />
        <Link to="/runs" className="icon-btn" aria-label="Execution history" data-tip="Execution history">
          <Activity size={18} aria-hidden />
        </Link>
        {me?.is_superadmin && <IconButton icon={RefreshCw} label="Sync catalog" disabled={busy} onClick={async () => (await run(() => post("/v1/admin/workflows/sync"), "Synced")) && dash.reload()} />}
        {can(role, "write") && (
          <Link to="/workflows/new" className="btn primary">
            <Plus size={16} aria-hidden />
            New
          </Link>
        )}
      </div>
      <div className="counters">
        {COUNTERS.map((k) => (
          <button key={k.key || "all"} type="button" className={`counter ${status === k.key ? "on" : ""}`} onClick={() => setStatus(k.key)} aria-pressed={status === k.key}>
            <span className="v">{countOf(k.key)}</span>
            <span className="k">
              <k.icon size={13} aria-hidden color={k.tone ? `var(--${k.tone})` : undefined} />
              {k.label}
            </span>
          </button>
        ))}
      </div>
      <div className="row">
        <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
        <Seg
          label="Source"
          value={kind}
          onChange={setKind}
          options={[
            { value: "all", label: "All", icon: Layers },
            { value: "catalog", label: "Catalog", icon: Workflow },
            { value: "custom", label: "Custom", icon: Sparkles },
          ]}
        />
        <Select label="Category" compact value={category} onChange={(e) => setCategory(e.target.value)} options={[{ value: "", label: "All" }, ...categories.map((x) => ({ value: x, label: x.replace(/_/g, " ") }))]} />
        <Select label="Integration" compact value={integration} onChange={(e) => setIntegration(e.target.value)} options={[{ value: "", label: "All" }, ...INTEGRATIONS.map((x) => ({ value: x, label: x.replace(/_/g, " ") }))]} />
        <span className="faint" style={{ marginLeft: "auto" }}>
          {items.length} / {c?.total ?? "—"}
          {c ? ` · ${c.catalog} catalog · ${c.custom} custom` : ""}
        </span>
      </div>
      <LoadState loading={dash.loading && !dash.data} error={dash.error}>
        {items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Name</th>
                <th>Category</th>
                <th>Integrations</th>
                <th>Status</th>
                <th>Last run</th>
                <th>7 days</th>
              </tr>
            </thead>
            <tbody>
              {items.map((w) => {
                const openIt = () => (w.kind === "custom" ? nav(`/workflows/${w.id}`) : setOpen(w.id));
                return (
                  <tr key={w.id} className="click" tabIndex={0} onClick={openIt} onKeyDown={(e) => e.key === "Enter" && openIt()}>
                    <td className="mono">{w.id}</td>
                    <td>
                      <div style={{ fontWeight: 550 }}>
                        {w.name} {w.kind === "custom" && <Sparkles size={12} color="var(--accent)" aria-label="Custom" />}
                      </div>
                      <div className="faint">
                        {triggerText(w.trigger)} · {w.version}
                        {w.created_via ? ` · via ${w.created_via}` : ""}
                      </div>
                    </td>
                    <td className="faint">{String(w.category ?? "").replace(/_/g, " ")}</td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        {w.integrations.filter((x) => x !== "internal").slice(0, 3).map((x) => (
                          <Chip key={x}>{x.replace("meta_", "")}</Chip>
                        ))}
                      </div>
                    </td>
                    <td>
                      <div className="row" style={{ flexWrap: "nowrap", gap: 6 }}>
                        <Status value={w.status} />
                        {w.requires_approval && <ShieldCheck size={14} color="var(--warn)" aria-label="Has approval step" />}
                      </div>
                    </td>
                    <td>
                      {w.last_run_at ? (
                        <div className="row" style={{ flexWrap: "nowrap", gap: 6 }}>
                          <span className={`dot ${ACTIVITY_TONE[w.activity ?? ""] ?? ""} ${w.activity === "running" ? "pulse" : ""}`} aria-hidden />
                          <span className="faint">
                            {fmtDate(w.last_run_at)} · {fmtDuration(w.last_duration_ms)}
                          </span>
                        </div>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                    <td className="faint">
                      {w.runs_7d}
                      {w.failures_7d > 0 && <span style={{ color: "var(--danger)" }}> · {w.failures_7d}✕</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <Empty icon={Workflow} text="No workflows" />
        )}
      </LoadState>
      <WorkflowDrawer brandId={brandId} id={open} onClose={() => setOpen(null)} />
    </div>
  );
}

function Tags({ label, values, icon }: { label: string; values?: string[]; icon?: typeof GitBranch }) {
  if (!values?.length) return null;
  return (
    <div>
      <div className="faint" style={{ marginBottom: 6 }}>
        {label}
      </div>
      <div className="row">
        {values.map((v) => (
          <Chip key={v} icon={icon}>
            {v}
          </Chip>
        ))}
      </div>
    </div>
  );
}

function WorkflowDrawer({ brandId, id, onClose }: { brandId: string; id: string | null; onClose: () => void }) {
  const [tab, setTab] = useState<"diagram" | "spec" | "config" | "history">("diagram");
  const w = useLoad(id ? () => get<any>(`/v1/workflows/${id}`) : null, [id]);
  const spec = w.data?.spec ?? w.data;
  const closure: any[] = w.data?.dependencies ?? w.data?.closure ?? [];

  return (
    <Drawer
      open={!!id}
      onClose={() => {
        setTab("diagram");
        onClose();
      }}
      title={
        spec ? (
          <span>
            <span className="mono faint">{spec.id}</span> {spec.name}
          </span>
        ) : (
          "Workflow"
        )
      }
    >
      <Seg
        label="Section"
        value={tab}
        onChange={setTab}
        options={[
          { value: "diagram", label: "Diagram", icon: GitBranch },
          { value: "spec", label: "Spec", icon: Layers },
          { value: "config", label: "Config", icon: Settings2 },
          { value: "history", label: "History", icon: History },
        ]}
      />
      <LoadState loading={w.loading} error={w.error}>
        {spec && tab === "diagram" && <FlowDiagram nodes={catalogNodes(spec)} />}
        {spec && tab === "spec" && (
          <>
            <div className="row">
              <Chip>phase {spec.phase}</Chip>
              <Chip>{String(spec.category).replace(/_/g, " ")}</Chip>
              <Chip>{spec.kind}</Chip>
              <Chip>v{spec.version}</Chip>
              <Status value={spec.build_status ?? "proposed"} />
              {spec.requires_approval && (
                <Chip tone="warn" icon={ShieldCheck}>
                  approval
                </Chip>
              )}
            </div>
            <p className="muted" style={{ margin: 0 }}>
              {spec.description}
            </p>
            <div className="faint">
              Trigger · {spec.trigger?.type} {spec.trigger?.detail ? `· ${spec.trigger.detail}` : ""}
            </div>
            <Tags label="Depends on" values={spec.depends_on} icon={GitBranch} />
            <Tags label="Sub-workflows" values={spec.subworkflows} icon={Workflow} />
            <Tags label="Integrations" values={spec.integrations} />
            <Tags label="MCP tools" values={spec.mcp_tools} />
            <Tags label="Approval actions" values={spec.approval_actions} icon={ShieldCheck} />
            {closure.length > 0 && (
              <div className="list">
                {closure.map((d: any) => (
                  <div className="item" key={d.id ?? d}>
                    <GitBranch size={16} className="muted" aria-hidden />
                    <span className="mono">{d.id ?? d}</span>
                    <span className="grow">{d.name ?? ""}</span>
                    {d.build_status && <Status value={d.build_status} />}
                  </div>
                ))}
              </div>
            )}
            {spec.steps?.length > 0 && (
              <div className="list">
                {spec.steps.map((s: any, i: number) => (
                  <div className="item" key={i}>
                    <Chip>{i + 1}</Chip>
                    <span className="grow">{typeof s === "string" ? s : (s.name ?? s.description ?? JSON.stringify(s))}</span>
                  </div>
                ))}
              </div>
            )}
            {spec.api_calls?.length > 0 && <pre className="code">{JSON.stringify(spec.api_calls, null, 2)}</pre>}
          </>
        )}
        {spec && tab === "config" && <Config brandId={brandId} spec={spec} />}
        {spec && tab === "history" && <ConfigHistory brandId={brandId} id={spec.id} />}
      </LoadState>
    </Drawer>
  );
}

function Config({ brandId, spec }: { brandId: string; spec: any }) {
  const { role } = useSession();
  const { run, busy } = useAction();
  const cfg = useLoad(() => get<any>(b(brandId, `/workflows/${spec.id}/config`)), [brandId, spec.id]);
  const [text, setText] = useState<string | null>(null);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const current = cfg.data?.config ?? spec.default_config ?? {};
  const isEnabled = enabled ?? !!cfg.data?.enabled;
  const json = text ?? JSON.stringify(current, null, 2);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = null;
  }

  return (
    <>
      <div className="row">
        <Switch label="Enabled" checked={isEnabled} onChange={setEnabled} />
        {cfg.data?.version != null && <Chip>v{cfg.data.version}</Chip>}
        {cfg.data?.pending_approval_id && <Chip tone="warn">enable pending</Chip>}
      </div>
      <TextArea label="Config (JSON)" rows={12} className="mono" value={json} onChange={(e) => setText(e.target.value)} />
      {!parsed && <span style={{ color: "var(--danger)", fontSize: 12 }}>Invalid JSON</span>}
      {spec.config_schema && (
        <details>
          <summary className="faint">Schema</summary>
          <pre className="code">{JSON.stringify(spec.config_schema, null, 2)}</pre>
        </details>
      )}
      <span className="faint">Enabling a workflow needs approval.</span>
      {can(role, "admin") && (
        <div className="row end">
          {spec.kind === "workflow" && !!cfg.data?.enabled && (
            <Button
              icon={Play}
              busy={busy}
              disabled={!parsed}
              onClick={() => run(() => post(b(brandId, `/workflows/${spec.id}/run`), { input: {} }), "Run queued")}
            >
              Run now
            </Button>
          )}
          <Button
            variant="primary"
            icon={Save}
            busy={busy}
            disabled={!parsed}
            onClick={async () => {
              if (await run(() => put(b(brandId, `/workflows/${spec.id}/config`), { enabled: isEnabled, config: parsed }), "Saved")) {
                setText(null);
                setEnabled(null);
                cfg.reload();
              }
            }}
          >
            Save
          </Button>
        </div>
      )}
    </>
  );
}

function ConfigHistory({ brandId, id }: { brandId: string; id: string }) {
  const h = useLoad(() => get<{ items: any[] }>(b(brandId, `/workflows/${id}/config/history`)), [brandId, id]);
  return (
    <LoadState loading={h.loading} error={h.error}>
      {h.data?.items.length ? (
        <div className="list">
          {h.data.items.map((v) => (
            <div className="item" key={v.id ?? v.version}>
              <Chip>v{v.version}</Chip>
              <span className="grow faint">{fmtDate(v.created_at)}</span>
              <Status value={v.enabled ? "active" : "disabled"} />
            </div>
          ))}
        </div>
      ) : (
        <Empty icon={History} text="No versions" />
      )}
    </LoadState>
  );
}

