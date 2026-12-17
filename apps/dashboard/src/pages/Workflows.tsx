import { Activity, GitBranch, History, Layers, Play, RefreshCw, Save, Search, Settings2, ShieldCheck, Workflow } from "lucide-react";
import { useMemo, useState } from "react";
import { b, get, post, put } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

const PHASES = Array.from({ length: 17 }, (_, i) => String(i + 1));

export function WorkflowsPage() {
  const brandId = useBrand();
  const { me } = useSession();
  const [view, setView] = useState<"catalog" | "runs">("catalog");
  const [phase, setPhase] = useState("");
  const [category, setCategory] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const { run, busy } = useAction();
  const list = useLoad(() => get<{ items: any[] }>(`/v1/workflows?${phase ? `phase=${phase}&` : ""}${category ? `category=${category}` : ""}`), [phase, category]);
  const all = useLoad(() => get<{ items: any[] }>("/v1/workflows"), []);
  const categories = useMemo(() => Array.from(new Set((all.data?.items ?? []).map((w) => w.category).filter(Boolean))).sort(), [all.data]);
  const items = (list.data?.items ?? []).filter((w) => !q || `${w.id} ${w.name} ${w.description ?? ""}`.toLowerCase().includes(q.toLowerCase()));

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Workflows</h1>
        <Seg
          label="View"
          value={view}
          onChange={setView}
          options={[
            { value: "catalog", label: "Catalog", icon: Layers },
            { value: "runs", label: "Runs", icon: Activity },
          ]}
        />
        {me?.is_superadmin && <IconButton icon={RefreshCw} label="Sync catalog" disabled={busy} onClick={async () => (await run(() => post("/v1/admin/workflows/sync"), "Synced")) && (list.reload(), all.reload())} />}
      </div>
      {view === "runs" ? (
        <Runs brandId={brandId} />
      ) : (
        <>
          <div className="row">
            <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
            <Select label="Phase" compact value={phase} onChange={(e) => setPhase(e.target.value)} options={["", ...PHASES]} />
            <Select label="Category" compact value={category} onChange={(e) => setCategory(e.target.value)} options={[{ value: "", label: "All" }, ...categories.map((c) => ({ value: c, label: c.replace(/_/g, " ") }))]} />
            <span className="faint" style={{ marginLeft: "auto" }}>
              {items.length} / {all.data?.items.length ?? "—"}
            </span>
          </div>
          <LoadState loading={list.loading} error={list.error}>
            {items.length ? (
              <table className="table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Name</th>
                    <th>Phase</th>
                    <th>Category</th>
                    <th>Deps</th>
                    <th>Build</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((w) => (
                    <tr key={w.id} className="click" tabIndex={0} onClick={() => setOpen(w.id)} onKeyDown={(e) => e.key === "Enter" && setOpen(w.id)}>
                      <td className="mono">{w.id}</td>
                      <td>
                        <div style={{ fontWeight: 550 }}>{w.name}</div>
                        <div className="faint">{w.trigger?.type ?? w.kind}</div>
                      </td>
                      <td>{w.phase}</td>
                      <td className="faint">{String(w.category ?? "").replace(/_/g, " ")}</td>
                      <td>{w.depends_on?.length ?? 0}</td>
                      <td>
                        <div className="row" style={{ flexWrap: "nowrap" }}>
                          <Status value={w.build_status ?? "proposed"} />
                          {w.requires_approval && <ShieldCheck size={14} color="var(--warn)" aria-label="Approval-gated" />}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Empty icon={Workflow} text="No workflows" />
            )}
          </LoadState>
        </>
      )}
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
  const [tab, setTab] = useState<"spec" | "config" | "history">("spec");
  const w = useLoad(id ? () => get<any>(`/v1/workflows/${id}`) : null, [id]);
  const spec = w.data?.spec ?? w.data;
  const closure: any[] = w.data?.dependencies ?? w.data?.closure ?? [];

  return (
    <Drawer
      open={!!id}
      onClose={() => {
        setTab("spec");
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
          { value: "spec", label: "Spec", icon: Layers },
          { value: "config", label: "Config", icon: Settings2 },
          { value: "history", label: "History", icon: History },
        ]}
      />
      <LoadState loading={w.loading} error={w.error}>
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

function Runs({ brandId }: { brandId: string }) {
  const [status, setStatus] = useState("");
  const r = useLoad(() => get<{ items: any[] }>(b(brandId, `/workflow-runs?limit=100${status ? `&status=${status}` : ""}`)), [brandId, status]);
  return (
    <>
      <div className="row">
        <Select label="Status" compact value={status} onChange={(e) => setStatus(e.target.value)} options={["", "queued", "running", "succeeded", "failed", "blocked", "awaiting_approval", "waiting", "cancelled"]} />
      </div>
      <LoadState loading={r.loading} error={r.error}>
        {r.data?.items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Trigger</th>
                <th>Started</th>
                <th>Finished</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {r.data.items.map((x) => (
                <tr key={x.id}>
                  <td className="mono">{x.workflow_id}</td>
                  <td className="faint">{x.trigger}</td>
                  <td className="faint">{fmtDate(x.started_at ?? x.created_at)}</td>
                  <td className="faint">{fmtDate(x.finished_at)}</td>
                  <td>
                    <Status value={x.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty icon={Play} text="No runs" />
        )}
      </LoadState>
    </>
  );
}
