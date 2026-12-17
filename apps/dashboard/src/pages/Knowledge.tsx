import { BookOpen, Plus, Search, Trash2 } from "lucide-react";
import { useState } from "react";
import { b, del, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Drawer, Empty, Field, IconButton, LoadState, Status, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

export function KnowledgePage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState(false);
  const docs = useLoad(() => get<{ items: any[] }>(b(brandId, "/kb/documents?limit=200")), [brandId]);
  const hits = useLoad(q.length > 2 ? () => get<{ items: any[] }>(b(brandId, `/kb/search?q=${encodeURIComponent(q)}`)) : null, [brandId, q]);
  const { run } = useAction();

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Knowledge</h1>
        <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
        {can(role, "write") && <IconButton icon={Plus} label="New document" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      {q.length > 2 && (
        <Card title="Matches" icon={Search}>
          <LoadState loading={hits.loading} error={hits.error}>
            {hits.data?.items.length ? (
              <div className="list">
                {hits.data.items.map((h: any, i: number) => (
                  <div className="item" key={h.id ?? i}>
                    <div className="grow">
                      <div className="title">{h.title ?? h.document_title}</div>
                      <div className="faint">{String(h.content ?? h.snippet ?? "").slice(0, 220)}</div>
                    </div>
                    {h.rank != null && <Chip>{Number(h.rank).toFixed(2)}</Chip>}
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={Search} text="No match" />
            )}
          </LoadState>
        </Card>
      )}
      <Card>
        <LoadState loading={docs.loading} error={docs.error}>
          {docs.data?.items.length ? (
            <div className="list">
              {docs.data.items.map((d) => (
                <div className="item" key={d.id}>
                  <BookOpen size={18} className="muted" aria-hidden />
                  <div className="grow">
                    <div className="title">{d.title}</div>
                    <div className="faint">v{d.version} · {fmtDate(d.updated_at)}</div>
                  </div>
                  <Status value={d.status} />
                  {can(role, "write") && <IconButton icon={Trash2} label="Archive" variant="danger" onClick={async () => (await run(() => del(b(brandId, `/kb/documents/${d.id}`)), "Archived")) && docs.reload()} />}
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={BookOpen} text="No documents" />
          )}
        </LoadState>
      </Card>
      <NewDoc brandId={brandId} open={adding} onClose={() => setAdding(false)} onDone={docs.reload} />
    </div>
  );
}

function NewDoc({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ title: "", content: "", source_url: "" });
  const { run, busy } = useAction();
  return (
    <Drawer open={open} onClose={onClose} title="New document">
      <Field label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
      <Field label="Source URL" value={f.source_url} onChange={(e) => setF({ ...f, source_url: e.target.value })} />
      <TextArea label="Content" rows={12} value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} />
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        onClick={async () => {
          if (await run(() => post(b(brandId, "/kb/documents"), { title: f.title, content: f.content, source_url: f.source_url || undefined }), "Saved")) {
            onDone();
            onClose();
            setF({ title: "", content: "", source_url: "" });
          }
        }}
      >
        Save
      </Button>
    </Drawer>
  );
}
