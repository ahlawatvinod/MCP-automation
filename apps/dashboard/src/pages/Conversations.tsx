import { AlertTriangle, Bot, CheckCircle2, Hand, MessagesSquare, Search, Send, Sparkles, UserRound } from "lucide-react";
import { useState } from "react";
import { b, get, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Card, Chip, Empty, Field, IconButton, LoadState, Seg, Status, fmtDate, useAction, useLoad } from "../ui.tsx";

export function ConversationsPage() {
  const brandId = useBrand();
  const [tab, setTab] = useState<"open" | "pending_human" | "closed" | "escalations">("open");
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState("");

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Conversations</h1>
        <Seg
          label="View"
          value={tab}
          onChange={(v) => {
            setTab(v);
            setSelected(null);
          }}
          options={[
            { value: "open", label: "Open", icon: MessagesSquare },
            { value: "pending_human", label: "Human", icon: Hand },
            { value: "closed", label: "Closed", icon: CheckCircle2 },
            { value: "escalations", label: "Escalations", icon: AlertTriangle },
          ]}
        />
      </div>
      {tab === "escalations" ? (
        <Escalations brandId={brandId} />
      ) : (
        <div className="split">
          <Card>
            <Field label="Search" icon={Search} compact value={q} onChange={(e) => setQ(e.target.value)} />
            <ConversationList brandId={brandId} status={tab} q={q} selected={selected} onSelect={setSelected} />
          </Card>
          {selected ? <Thread brandId={brandId} id={selected} /> : <Card><Empty icon={MessagesSquare} text="Select a conversation" /></Card>}
        </div>
      )}
    </div>
  );
}

function ConversationList({ brandId, status, q, selected, onSelect }: { brandId: string; status: string; q: string; selected: string | null; onSelect: (id: string) => void }) {
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, `/conversations?status=${status}&limit=100`)), [brandId, status]);
  const items = (list.data?.items ?? []).filter((c) => !q || JSON.stringify(c).toLowerCase().includes(q.toLowerCase()));
  return (
    <LoadState loading={list.loading} error={list.error}>
      {items.length ? (
        <div className="list">
          {items.map((c) => (
            <div key={c.id} className={`item click ${selected === c.id ? "selected" : ""}`} tabIndex={0} onClick={() => onSelect(c.id)} onKeyDown={(e) => e.key === "Enter" && onSelect(c.id)}>
              <UserRound size={18} className="muted" aria-hidden />
              <div className="grow">
                <div className="title">{c.contact_name ?? c.name ?? c.phone_e164 ?? "Contact"}</div>
                <div className="faint">{fmtDate(c.last_message_at)}</div>
              </div>
              {c.ai_enabled ? <Bot size={16} aria-label="AI on" /> : <Hand size={16} aria-label="Human" />}
            </div>
          ))}
        </div>
      ) : (
        <Empty icon={MessagesSquare} text="None" />
      )}
    </LoadState>
  );
}

function Thread({ brandId, id }: { brandId: string; id: string }) {
  const { role } = useSession();
  const [text, setText] = useState("");
  const [draft, setDraft] = useState<any>(null);
  const { run, busy } = useAction();
  const conv = useLoad(() => get<any>(b(brandId, `/conversations/${id}`)), [brandId, id]);
  const c = conv.data;
  const messages: any[] = c?.messages ?? [];
  const windowOpen = c?.window_expires_at && new Date(c.window_expires_at) > new Date();

  async function send() {
    const r = await run(() => post(b(brandId, `/conversations/${id}/reply`), { text }), "Sent");
    if (r) {
      setText("");
      conv.reload();
    }
  }
  async function handoff(ai: boolean) {
    const r = await run(() => post(b(brandId, `/conversations/${id}/handoff`), { ai_enabled: ai }), ai ? "AI on" : "Handed to human");
    if (r) conv.reload();
  }
  async function aiDraft() {
    const r = await run(() => post<any>(b(brandId, "/support/draft-reply"), { conversation_id: id }), "Draft ready");
    if (r) {
      setDraft(r);
      if (r.reply) setText(r.reply);
    }
  }

  return (
    <Card
      title={c?.contact?.name ?? c?.contact_name ?? c?.contact?.phone_e164 ?? "Conversation"}
      actions={
        c && (
          <div className="row">
            <Status value={c.status} />
            <Chip tone={windowOpen ? "ok" : "warn"}>{windowOpen ? `24h open · ${fmtDate(c.window_expires_at)}` : "24h closed"}</Chip>
            {c.ai_enabled ? <IconButton icon={Hand} label="Hand to human" onClick={() => handoff(false)} /> : <IconButton icon={Bot} label="Give back to AI" onClick={() => handoff(true)} />}
          </div>
        )
      }
    >
      <LoadState loading={conv.loading} error={conv.error}>
        <div className="bubbles">
          {messages.map((m) => (
            <div key={m.id} className={`bubble ${m.direction === "outbound" ? "out" : ""} ${m.status === "blocked" ? "blocked" : ""}`}>
              {m.body?.text ?? m.body?.template?.name ?? m.body?.name ?? JSON.stringify(m.body)}
              <span className="meta">
                {fmtDate(m.created_at)} · {m.sent_by_kind ?? m.direction} · {m.status}
              </span>
            </div>
          ))}
          {!messages.length && <Empty icon={MessagesSquare} text="No messages" />}
        </div>
        {draft && (
          <div className="row">
            <Chip icon={Sparkles}>{draft.intent ?? "draft"}</Chip>
            <Chip tone={draft.confidence >= 0.6 ? "ok" : "warn"}>{Math.round((draft.confidence ?? 0) * 100)}%</Chip>
            {draft.needs_human && <Chip tone="warn">needs human</Chip>}
          </div>
        )}
        {can(role, "write") && (
          <div className="row" style={{ flexWrap: "nowrap" }}>
            <Field label={windowOpen ? "Reply" : "Window closed — template only"} value={text} disabled={!windowOpen} onChange={(e) => setText(e.target.value)} className="grow-field" />
            <IconButton icon={Sparkles} label="AI draft" variant="filled" onClick={aiDraft} disabled={busy} />
            <IconButton icon={Send} label="Send" variant="accent" onClick={send} disabled={!text || busy || !windowOpen} />
          </div>
        )}
      </LoadState>
    </Card>
  );
}

function Escalations({ brandId }: { brandId: string }) {
  const list = useLoad(() => get<{ items: any[] }>(b(brandId, "/escalations?limit=100")), [brandId]);
  const { run } = useAction();
  return (
    <Card>
      <LoadState loading={list.loading} error={list.error}>
        {list.data?.items.length ? (
          <div className="list">
            {list.data.items.map((e) => (
              <div key={e.id} className="item">
                <AlertTriangle size={18} color={e.priority === "urgent" ? "var(--danger)" : "var(--warn)"} aria-hidden />
                <div className="grow">
                  <div className="title">{String(e.reason).replace(/_/g, " ")}</div>
                  <div className="faint">{fmtDate(e.created_at)}</div>
                </div>
                <Status value={e.priority} />
                <Status value={e.status} />
                {e.status !== "resolved" && (
                  <IconButton icon={CheckCircle2} label="Resolve" variant="ok" onClick={async () => (await run(() => post(b(brandId, `/escalations/${e.id}/resolve`), {}), "Resolved")) && list.reload()} />
                )}
              </div>
            ))}
          </div>
        ) : (
          <Empty icon={CheckCircle2} text="No escalations" />
        )}
      </LoadState>
    </Card>
  );
}
