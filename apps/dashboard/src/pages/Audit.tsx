import { ScrollText, Search } from "lucide-react";
import { Fragment, useState } from "react";
import { b, get } from "../api.ts";
import { useBrand } from "../session.tsx";
import { Card, Empty, Field, LoadState, fmtDate, useLoad } from "../ui.tsx";

export function AuditPage() {
  const brandId = useBrand();
  const [action, setAction] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, `/audit?limit=200${action ? `&action=${encodeURIComponent(action)}` : ""}`)), [brandId, action]);

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Audit</h1>
        <Field label="Action" icon={Search} compact value={action} onChange={(e) => setAction(e.target.value)} />
      </div>
      <Card>
        <LoadState loading={list.loading} error={list.error}>
          {list.data?.items.length ? (
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Action</th>
                  <th>Actor</th>
                  <th>Target</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((a) => (
                  <Fragment key={a.id}>
                    <tr className="click" tabIndex={0} onClick={() => setOpen(open === a.id ? null : a.id)} onKeyDown={(e) => e.key === "Enter" && setOpen(open === a.id ? null : a.id)}>
                      <td className="faint">{fmtDate(a.created_at)}</td>
                      <td className="mono">{a.action}</td>
                      <td className="faint">
                        {a.actor_kind}
                        {a.actor_email ? ` · ${a.actor_email}` : ""}
                      </td>
                      <td className="faint">
                        {a.target_type} <span className="mono">{String(a.target_id ?? "").slice(0, 8)}</span>
                      </td>
                    </tr>
                    {open === a.id && (
                      <tr>
                        <td colSpan={4}>
                          <pre className="code">{JSON.stringify(a.metadata ?? {}, null, 2)}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty icon={ScrollText} text="No entries" />
          )}
        </LoadState>
      </Card>
    </div>
  );
}
