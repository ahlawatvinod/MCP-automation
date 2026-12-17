import { Activity, CheckCircle2, Hourglass, Loader2, Play, RotateCcw, Search, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { b, get, post } from "../api.ts";
import { useLive } from "../live.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, LoadState, Select, Stat, Status, fmtDate, useAction, useLoad } from "../ui.tsx";
import { fmtDuration } from "./wf.tsx";

const STATUSES = ["", "queued", "running", "waiting", "awaiting_approval", "succeeded", "failed", "blocked", "cancelled"];
const RETRYABLE = ["failed", "blocked", "cancelled"];
const dur = (r: any) => (r.started_at ? fmtDuration((r.finished_at ? new Date(r.finished_at).getTime() : Date.now()) - new Date(r.started_at).getTime()) : "—");

/** Execution history: every run of every workflow in the brand, with retry and an activity timeline. */
export function RunsPage() {
  const brandId = useBrand();
  const [params, setParams] = useSearchParams();
  const [status, setStatus] = useState("");
  const [workflow, setWorkflow] = useState(params.get("workflow") ?? "");
  const open = params.get("open");
  const { counters, connected } = useLive(brandId);
  const valid = /^((MX|SW)-\d{3}|CW-\d{4})$/.test(workflow.trim().toUpperCase());
  const r = useLoad(
    brandId ? () => get<{ items: any[] }>(b(brandId, `/workflow-runs?limit=200${status ? `&status=${status}` : ""}${valid ? `&workflow_id=${workflow.trim().toUpperCase()}` : ""}`)) : null,
    [brandId, status, valid ? workflow : ""],
  );
  useEffect(() => {
    if (counters?.changed_at) r.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counters?.changed_at]);
  const setOpen = (id: string | null) => {
    const p = new URLSearchParams(params);
    if (id) p.set("open", id);
    else p.delete("open");
    setParams(p, { replace: true });
  };

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Execution history</h1>
        <span className={`dot ${connected ? "ok pulse" : ""}`} title={connected ? "Live" : "Offline"} aria-label={connected ? "Live updates on" : "Live updates off"} />
      </div>
      <div className="grid cols-4">
        <Stat icon={Loader2} label="Active" value={counters?.runs_active ?? "—"} tone="info" />
        <Stat icon={CheckCircle2} label="Succeeded 24h" value={counters?.runs_succeeded_24h ?? "—"} tone="ok" />
        <Stat icon={XCircle} label="Failed 24h" value={counters?.runs_failed_24h ?? "—"} tone={counters?.runs_failed_24h ? "danger" : undefined} />
        <Stat icon={ShieldCheck} label="Pending approvals" value={counters?.pending_approvals ?? "—"} tone={counters?.pending_approvals ? "warn" : undefined} />
      </div>
      <div className="row">
        <Field label="Workflow ID" icon={Search} compact className="mono" value={workflow} onChange={(e) => setWorkflow(e.target.value)} />
        <Select label="Status" compact value={status} onChange={(e) => setStatus(e.target.value)} options={STATUSES.map((s) => ({ value: s, label: s ? s.replace(/_/g, " ") : "All" }))} />
        <span className="faint" style={{ marginLeft: "auto" }}>
          {r.data?.items.length ?? "—"}
        </span>
      </div>
      <LoadState loading={r.loading && !r.data} error={r.error}>
        {r.data?.items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Status</th>
                <th>Trigger</th>
                <th>Started</th>
                <th>Duration</th>
                <th>Tries</th>
              </tr>
            </thead>
            <tbody>
              {r.data.items.map((x) => (
                <tr key={x.id} className="click" tabIndex={0} onClick={() => setOpen(x.id)} onKeyDown={(e) => e.key === "Enter" && setOpen(x.id)}>
                  <td>
                    <span className="mono">{x.workflow_id}</span>
                    {x.workflow_version ? <span className="faint"> v{x.workflow_version}</span> : null}
                  </td>
                  <td>
                    <Status value={x.status} />
                  </td>
                  <td className="faint">
                    {x.trigger}
                    {x.trigger_event ? ` · ${x.trigger_event}` : ""}
                  </td>
                  <td className="faint">{fmtDate(x.started_at)}</td>
                  <td className="faint">{dur(x)}</td>
                  <td className="faint">{x.attempts ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty icon={Activity} text="No runs" />
        )}
      </LoadState>
      <RunDetail brandId={brandId} id={open} onClose={() => setOpen(null)} onRetried={(id) => (setOpen(id), r.reload())} />
    </div>
  );
}

function RunDetail({ brandId, id, onClose, onRetried }: { brandId: string; id: string | null; onClose: () => void; onRetried: (id: string) => void }) {
  const { role } = useSession();
  const { run, busy } = useAction();
  const d = useLoad(id && brandId ? () => get<any>(b(brandId, `/workflow-runs/${id}`)) : null, [brandId, id]);
  const x = d.data;
  return (
    <Drawer open={!!id} onClose={onClose} title={x ? <span className="mono">{x.workflow_id}</span> : "Run"}>
      <LoadState loading={d.loading} error={d.error}>
        {x && (
          <>
            <div className="row">
              <Status value={x.status} />
              {x.workflow_version && <Chip>v{x.workflow_version}</Chip>}
              <Chip>{x.trigger}</Chip>
              <Chip icon={Hourglass}>{fmtDuration(x.duration_ms)}</Chip>
              {x.attempts > 0 && <Chip icon={RotateCcw}>{x.attempts}</Chip>}
            </div>
            <div className="faint">
              {fmtDate(x.started_at)} → {fmtDate(x.finished_at)}
              {x.started_by ? ` · ${x.started_by}` : ""}
            </div>
            {x.error && (
              <Card flat>
                <div className="row">
                  <XCircle size={16} color="var(--danger)" aria-hidden />
                  <span style={{ color: "var(--danger)" }}>{x.error.message ?? x.error.reason ?? "Error"}</span>
                </div>
                <pre className="json">{JSON.stringify(x.error, null, 2)}</pre>
              </Card>
            )}
            {x.approval && (
              <Link to="/approvals" className="item" style={{ color: "inherit", textDecoration: "none" }}>
                <ShieldCheck size={16} color="var(--warn)" aria-hidden />
                <span className="grow">{x.approval.title}</span>
                <Status value={x.approval.status} />
              </Link>
            )}
            <div className="timeline">
              {(x.activity ?? []).map((a: any) => (
                <div className="ev" key={a.id}>
                  <span className="when">{fmtDate(a.created_at)}</span>
                  <span className="mono">{a.action}</span>
                  <span className="faint">{a.actor_kind}</span>
                </div>
              ))}
              {!x.activity?.length && <span className="faint">No activity recorded</span>}
            </div>
            {x.input && Object.keys(x.input).length > 0 && (
              <details>
                <summary className="faint">Input</summary>
                <pre className="json">{JSON.stringify(x.input, null, 2)}</pre>
              </details>
            )}
            {x.output && (
              <details>
                <summary className="faint">Output</summary>
                <pre className="json">{JSON.stringify(x.output, null, 2)}</pre>
              </details>
            )}
            {RETRYABLE.includes(x.status) && can(role, "write") && (
              <Button
                icon={RotateCcw}
                busy={busy}
                onClick={async () => {
                  const r = await run(() => post<any>(b(brandId, `/workflow-runs/${x.id}/retry`), {}), "Retry queued");
                  if (r?.run_id ?? r?.id) onRetried(r.run_id ?? r.id);
                }}
              >
                Retry
              </Button>
            )}
            {x.workflow_id?.startsWith("CW-") && (
              <Link to={`/workflows/${x.workflow_id}`} className="btn">
                <Play size={16} aria-hidden />
                Open workflow
              </Link>
            )}
          </>
        )}
      </LoadState>
    </Drawer>
  );
}
