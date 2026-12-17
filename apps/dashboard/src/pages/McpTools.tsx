import { BookOpen, Cable, Copy, Eye, Hand, PenLine, Search, Send } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { get } from "../api.ts";
import { Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, useLoad, useToast } from "../ui.tsx";

interface Tool {
  name: string;
  title: string;
  area: string;
  description: string;
  scope: string;
  approval_actions: string[];
  kind: "read" | "write" | "request" | "outbound";
  input: unknown;
}
const KIND: Record<Tool["kind"], { icon: LucideIcon; tone?: "info" | "warn" | "accent" }> = {
  read: { icon: Eye },
  write: { icon: PenLine, tone: "info" },
  request: { icon: Hand, tone: "warn" },
  outbound: { icon: Send, tone: "accent" },
};

/** The tools Claude (or any MCP client) can call, straight from the MCP server's registry. */
export function McpToolsPage() {
  const toast = useToast();
  const [q, setQ] = useState("");
  const [area, setArea] = useState("");
  const [kind, setKind] = useState<"" | Tool["kind"]>("");
  const [open, setOpen] = useState<Tool | null>(null);
  const t = useLoad(() => get<{ endpoint: string; count: number; items: Tool[] }>("/v1/mcp/tools"), []);
  const all = t.data?.items ?? [];
  const areas = Array.from(new Set(all.map((x) => x.area))).sort();
  const needle = q.trim().toLowerCase();
  const items = all.filter((x) => (!area || x.area === area) && (!kind || x.kind === kind) && (!needle || `${x.name} ${x.title} ${x.description}`.toLowerCase().includes(needle)));

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>MCP tools</h1>
        <Link to="/connections" className="icon-btn" aria-label="Keys and connected apps" data-tip="Keys and connected apps">
          <Cable size={18} aria-hidden />
        </Link>
      </div>
      <Card flat>
        <div className="row">
          <span className="dot ok" aria-hidden />
          <span className="mono grow" style={{ overflowWrap: "anywhere" }}>
            {t.data?.endpoint ?? "…"}
          </span>
          <IconButton
            icon={Copy}
            label="Copy MCP URL"
            onClick={() => t.data && navigator.clipboard?.writeText(t.data.endpoint).then(() => toast("Copied", "ok"), () => toast("Copy failed", "warn"))}
          />
        </div>
        <ol className="faint" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
          <li>Claude → Settings → Connectors → Add custom connector → paste the URL</li>
          <li>Sign in with your Mikxx account and pick the brand</li>
          <li>Approve the scopes; everything a tool asks for still lands in Approvals</li>
        </ol>
      </Card>
      <div className="row">
        <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
        <Select label="Area" compact value={area} onChange={(e) => setArea(e.target.value)} options={[{ value: "", label: "All" }, ...areas]} />
        <Seg
          label="Kind"
          value={kind}
          onChange={setKind}
          options={[
            { value: "", label: "All" },
            { value: "read", label: "Read", icon: Eye },
            { value: "write", label: "Write", icon: PenLine },
            { value: "request", label: "Request", icon: Hand },
            { value: "outbound", label: "Send", icon: Send },
          ]}
        />
        <span className="faint" style={{ marginLeft: "auto" }}>
          {items.length} / {t.data?.count ?? "—"}
        </span>
      </div>
      <LoadState loading={t.loading} error={t.error}>
        {items.length ? (
          <table className="table">
            <thead>
              <tr>
                <th>Tool</th>
                <th>Area</th>
                <th>Kind</th>
                <th>Scope</th>
                <th>Approval</th>
              </tr>
            </thead>
            <tbody>
              {items.map((x) => {
                const k = KIND[x.kind];
                return (
                  <tr key={x.name} className="click" tabIndex={0} onClick={() => setOpen(x)} onKeyDown={(e) => e.key === "Enter" && setOpen(x)}>
                    <td>
                      <div className="mono" style={{ fontWeight: 550 }}>
                        {x.name}
                      </div>
                      <div className="faint">{x.title}</div>
                    </td>
                    <td className="faint">{x.area}</td>
                    <td>
                      <Chip tone={k.tone} icon={k.icon}>
                        {x.kind}
                      </Chip>
                    </td>
                    <td className="mono faint">{x.scope}</td>
                    <td className="faint">{x.approval_actions.join(", ") || "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <Empty icon={BookOpen} text="No tools" />
        )}
      </LoadState>
      <Drawer open={!!open} onClose={() => setOpen(null)} title={<span className="mono">{open?.name}</span>}>
        {open && (
          <>
            <div className="row">
              <Chip tone={KIND[open.kind].tone} icon={KIND[open.kind].icon}>
                {open.kind}
              </Chip>
              <Chip>{open.scope}</Chip>
              {open.approval_actions.map((a) => (
                <Chip key={a} tone="warn" icon={Hand}>
                  {a}
                </Chip>
              ))}
            </div>
            <p className="muted" style={{ margin: 0 }}>
              {open.description}
            </p>
            <pre className="json">{JSON.stringify(open.input, null, 2)}</pre>
          </>
        )}
      </Drawer>
    </div>
  );
}
