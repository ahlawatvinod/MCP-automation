import { Plus, Send, Share2 } from "lucide-react";
import { useState } from "react";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Drawer, Empty, Field, IconButton, LoadState, Select, Status, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

export function SocialPage() {
  const brandId = useBrand();
  const { role } = useSession();
  const [adding, setAdding] = useState(false);
  const { run, busy } = useAction();
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, "/social/posts?limit=100")), [brandId]);

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Social</h1>
        {can(role, "write") && <IconButton icon={Plus} label="New post" variant="accent" onClick={() => setAdding(true)} />}
      </div>
      <Card>
        <LoadState loading={list.loading} error={list.error}>
          {list.data?.items.length ? (
            <div className="list">
              {list.data.items.map((p) => (
                <div className="item" key={p.id}>
                  <Share2 size={18} className="muted" aria-hidden />
                  <div className="grow">
                    <div className="title">{p.content}</div>
                    <div className="faint">
                      {p.channel_name ?? p.channel_kind ?? "channel"} · {fmtDate(p.scheduled_at ?? p.created_at)}
                    </div>
                  </div>
                  <Status value={p.status} />
                  {can(role, "write") && p.status === "draft" && (
                    <IconButton icon={Send} label="Request publish" variant="accent" disabled={busy} onClick={async () => (await run(() => post(b(brandId, `/social/posts/${p.id}/request-publish`)))) && list.reload()} />
                  )}
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={Share2} text="No posts" />
          )}
        </LoadState>
      </Card>
      <NewPost brandId={brandId} open={adding} onClose={() => setAdding(false)} onDone={list.reload} />
    </div>
  );
}

function NewPost({ brandId, open, onClose, onDone }: { brandId: string; open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ channel_account_id: "", content: "", media_url: "", scheduled_at: "" });
  const { run, busy } = useAction();
  const channels = useLoad(open ? () => get<{ items: any[] }>(b(brandId, "/channels")) : null, [open, brandId]);
  const social = (channels.data?.items ?? []).filter((c) => ["facebook_page", "instagram_account", "instagram", "facebook"].includes(c.kind));
  return (
    <Drawer open={open} onClose={onClose} title="New post">
      <Select
        label="Account"
        value={f.channel_account_id}
        onChange={(e) => setF({ ...f, channel_account_id: e.target.value })}
        options={[{ value: "", label: social.length ? "Choose" : "None connected" }, ...social.map((c) => ({ value: c.id, label: `${c.display_name ?? c.external_id} · ${c.kind}` }))]}
      />
      <TextArea label="Text" rows={6} value={f.content} onChange={(e) => setF({ ...f, content: e.target.value })} />
      <Field label="Image URL" value={f.media_url} onChange={(e) => setF({ ...f, media_url: e.target.value })} />
      <Field label="Schedule" type="datetime-local" value={f.scheduled_at} onChange={(e) => setF({ ...f, scheduled_at: e.target.value })} />
      <span className="faint">Saved as draft. Publishing needs approval.</span>
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={!f.channel_account_id || !f.content}
        onClick={async () => {
          const body = {
            channel_account_id: f.channel_account_id,
            content: f.content,
            media: f.media_url ? [{ type: "image", url: f.media_url }] : undefined,
            scheduled_at: f.scheduled_at ? new Date(f.scheduled_at).toISOString() : undefined,
          };
          if (await run(() => post(b(brandId, "/social/posts"), body), "Draft saved")) {
            onDone();
            onClose();
          }
        }}
      >
        Save draft
      </Button>
    </Drawer>
  );
}
