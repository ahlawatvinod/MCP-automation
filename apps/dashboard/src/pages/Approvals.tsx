import { Check, Clock, Globe2, ShieldCheck, Users, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Chip, Drawer, Empty, LoadState, Seg, Select, Status, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

const STATUSES = ["pending", "approved", "executed", "rejected", "failed", "expired", "cancelled"];
const CATEGORIES = ["", "ad_spend", "bulk_campaign", "publish", "sensitive_action", "admin_change", "integration_activation", "template_submission"];

export function ApprovalsPage() {
  const brandId = useBrand();
  const { me, role } = useSession();
  const [params, setParams] = useSearchParams();
  const [scope, setScope] = useState<"brand" | "all">("brand");
  const [status, setStatus] = useState("pending");
  const [category, setCategory] = useState("");
  const selected = params.get("id");

  const list = useLoad(
    () =>
      scope === "all"
        ? get<{ items: any[] }>(`/v1/admin/approvals?status=${status}&limit=100`)
        : get<{ items: any[] }>(b(brandId, `/approvals?status=${status}${category ? `&category=${category}` : ""}&limit=100`)),
    [brandId, scope, status, category],
  );
  const items = (list.data?.items ?? []).filter((a) => !category || a.category === category);

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Approvals</h1>
        {me?.is_superadmin && (
          <Seg
            label="Scope"
            value={scope}
            onChange={setScope}
            options={[
              { value: "brand", label: "Brand", icon: ShieldCheck },
              { value: "all", label: "All brands", icon: Globe2 },
            ]}
          />
        )}
      </div>
      <div className="row">
        <Select label="Status" compact value={status} onChange={(e) => setStatus(e.target.value)} options={STATUSES} />
        <Select label="Category" compact value={category} onChange={(e) => setCategory(e.target.value)} options={CATEGORIES.map((c) => ({ value: c, label: c ? c.replace(/_/g, " ") : "All" }))} />
      </div>
      <LoadState loading={list.loading} error={list.error}>
        {items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Request</th>
                {scope === "all" && <th>Brand</th>}
                <th>Category</th>
                <th>Risk</th>
                <th>Needs</th>
                <th>Expires</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id} className="click" tabIndex={0} onClick={() => setParams({ id: a.id })} onKeyDown={(e) => e.key === "Enter" && setParams({ id: a.id })}>
                  <td>
                    <div style={{ fontWeight: 550 }}>{a.title}</div>
                    <div className="faint mono">{a.action}</div>
                  </td>
                  {scope === "all" && <td>{a.brand_name ?? <Chip tone="accent">Platform</Chip>}</td>}
                  <td>{String(a.category).replace(/_/g, " ")}</td>
                  <td>
                    <Status value={a.risk} />
                  </td>
                  <td>
                    <Chip icon={Users}>{a.required_approvals}</Chip>
                  </td>
                  <td className="faint">{fmtDate(a.expires_at)}</td>
                  <td>
                    <Status value={a.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty icon={ShieldCheck} text="Nothing here" />
        )}
      </LoadState>
      <ApprovalDrawer
        id={selected}
        brandId={items.find((a) => a.id === selected)?.brand_id ?? brandId}
        platform={scope === "all" && !items.find((a) => a.id === selected)?.brand_id}
        canDecide={can(role, "decide")}
        onClose={() => setParams({})}
        onDone={list.reload}
      />
    </div>
  );
}

function ApprovalDrawer({ id, brandId, platform, canDecide, onClose, onDone }: { id: string | null; brandId: string; platform: boolean; canDecide: boolean; onClose: () => void; onDone: () => void }) {
  const { me } = useSession();
  const [comment, setComment] = useState("");
  const { run, busy } = useAction();
  const detail = useLoad(id && !platform ? () => get<any>(b(brandId, `/approvals/${id}`)) : null, [id, brandId, platform]);
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    setComment("");
    setKey(null);
  }, [id]);

  const a = detail.data;
  const approvals = (a?.decisions ?? []).filter((d: any) => d.decision === "approve").length;
  const mine = a?.requested_by_id === me?.id;

  async function decide(decision: "approve" | "reject") {
    const path = platform ? `/v1/admin/approvals/${id}/decision` : b(brandId, `/approvals/${id}/decision`);
    const r = await run(() => post<any>(path, { decision, comment: comment || undefined }), decision === "approve" ? "Approved" : "Rejected");
    if (r) {
      if (r.execution?.ephemeral?.api_key) setKey(r.execution.ephemeral.api_key);
      onDone();
      if (!r.execution?.ephemeral) detail.reload();
    }
  }

  return (
    <Drawer open={!!id} onClose={onClose} title={a?.title ?? "Request"}>
      {platform ? (
        <PlatformDecision decide={decide} busy={busy} comment={comment} setComment={setComment} />
      ) : (
        <LoadState loading={detail.loading} error={detail.error}>
          {a && (
            <>
              <div className="row">
                <Status value={a.status} />
                <Status value={a.risk} />
                <Chip icon={Users}>
                  {approvals}/{a.required_approvals}
                </Chip>
                <Chip icon={Clock}>{fmtDate(a.expires_at)}</Chip>
              </div>
              {a.required_approvals > 1 && <span className="faint">Two different approvers needed{a.action.includes("live") || a.action.includes("over_cap") || a.action.includes("caps") ? ", one a superadmin" : ""}.</span>}
              <div className="grid cols-2" style={{ gridTemplateColumns: "1fr 1fr" }}>
                <Meta k="Action" v={<span className="mono">{a.action}</span>} />
                <Meta k="Requested by" v={`${a.requested_by_kind}${mine ? " (you)" : ""}`} />
                <Meta k="Created" v={fmtDate(a.created_at)} />
                <Meta k="Target" v={a.target_type ? `${a.target_type}` : "—"} />
              </div>
              {a.justification && <div className="card flat">{a.justification}</div>}
              <h3>Payload</h3>
              <pre className="code">{JSON.stringify(a.payload, null, 2)}</pre>
              <span className="faint mono">sha256 {String(a.payload_hash).slice(0, 16)}…</span>
              {a.decisions?.length > 0 && (
                <>
                  <h3>Votes</h3>
                  <div className="list">
                    {a.decisions.map((d: any) => (
                      <div className="item" key={d.decided_by + d.created_at}>
                        {d.decision === "approve" ? <Check size={16} color="var(--ok)" aria-label="Approved" /> : <X size={16} color="var(--danger)" aria-label="Rejected" />}
                        <div className="grow">
                          <div>{d.comment || <span className="faint">—</span>}</div>
                          <div className="faint">{d.decider_email ?? d.decider_name ?? (me?.id === d.decided_by ? "You" : `user ${String(d.decided_by).slice(0, 8)}`)}</div>
                        </div>
                        {d.as_superadmin && <Chip tone="accent">superadmin</Chip>}
                        <span className="faint">{fmtDate(d.created_at)}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {a.result && (
                <>
                  <h3>Result</h3>
                  <pre className="code">{JSON.stringify(a.result, null, 2)}</pre>
                </>
              )}
              {key && (
                <div className="card flat">
                  <strong>API key — shown once</strong>
                  <pre className="code">{key}</pre>
                </div>
              )}
              {a.status === "pending" && canDecide && !mine && (
                <>
                  <TextArea label="Comment" value={comment} onChange={(e) => setComment(e.target.value)} />
                  <div className="row end">
                    <Button variant="danger" icon={X} busy={busy} onClick={() => decide("reject")}>
                      Reject
                    </Button>
                    <Button variant="primary" icon={Check} busy={busy} onClick={() => decide("approve")}>
                      Approve
                    </Button>
                  </div>
                </>
              )}
              {a.status === "pending" && mine && <span className="faint">You requested this. Another approver must decide.</span>}
            </>
          )}
        </LoadState>
      )}
    </Drawer>
  );
}

function PlatformDecision({ decide, busy, comment, setComment }: { decide: (d: "approve" | "reject") => void; busy: boolean; comment: string; setComment: (s: string) => void }) {
  return (
    <>
      <Chip tone="accent">Platform request</Chip>
      <TextArea label="Comment" value={comment} onChange={(e) => setComment(e.target.value)} />
      <div className="row end">
        <Button variant="danger" icon={X} busy={busy} onClick={() => decide("reject")}>
          Reject
        </Button>
        <Button variant="primary" icon={Check} busy={busy} onClick={() => decide("approve")}>
          Approve
        </Button>
      </div>
    </>
  );
}

function Meta({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="stat">
      <span className="faint">{k}</span>
      <span>{v}</span>
    </div>
  );
}
