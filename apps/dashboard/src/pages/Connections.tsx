import { AppWindow, Bot, Building2, Clock, Copy, KeyRound, Link2, Plus, Unplug } from "lucide-react";
import { useState } from "react";
import { b, del, get, isApprovalPending, post } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Button, Card, Chip, Confirm, Drawer, Empty, Field, IconButton, LoadState, Seg, Select, fmtDate, useAction, useLoad, useToast } from "../ui.tsx";

interface Grant {
  id: string;
  brand_id: string;
  brand_name?: string;
  user_email?: string | null;
  client_id: string;
  client_name: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
}
interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  client_kind: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  active: boolean;
}
interface OAuthClient {
  client_id: string;
  name: string;
  redirect_uris: string[];
  created_via: "dcr" | "admin";
  token_endpoint_auth_method: string;
  active_grants: number;
  last_used_at: string | null;
  disabled_at: string | null;
}

type Pending = { title: string; run: () => Promise<unknown>; reload: () => void } | null;

/** Connected apps: the person's OAuth connections, the brand's connections and MCP keys (admins), OAuth clients (superadmins). */
export function ConnectionsPage() {
  const { me, role } = useSession();
  const brandId = useBrand();
  const admin = can(role, "admin");
  const { run } = useAction();
  const [confirm, setConfirm] = useState<Pending>(null);
  const [newKey, setNewKey] = useState(false);
  const [newClient, setNewClient] = useState(false);

  const mine = useLoad(() => get<{ items: Grant[] }>("/v1/me/oauth-grants"), []);
  const brandGrants = useLoad(admin && brandId ? () => get<{ items: Grant[] }>(b(brandId, "/oauth-grants")) : null, [brandId, admin]);
  const keys = useLoad(admin && brandId ? () => get<{ items: ApiKey[] }>(b(brandId, "/api-keys")) : null, [brandId, admin]);
  const clients = useLoad(me?.is_superadmin ? () => get<{ items: OAuthClient[] }>("/v1/admin/oauth-clients") : null, [me?.is_superadmin]);

  const grantList = (items: Grant[] | undefined, mineOnly: boolean, reload: () => void) =>
    items?.length ? (
      <div className="list">
        {items.map((g) => (
          <div className="item" key={g.id}>
            <Bot size={16} className="muted" aria-hidden />
            <div className="grow">
              <div className="title">{g.client_name}</div>
              <div className="faint">
                {mineOnly ? g.brand_name : g.user_email ?? "—"} · {fmtDate(g.last_used_at ?? g.created_at)}
              </div>
            </div>
            <Chip>{g.scopes.length}</Chip>
            <IconButton
              icon={Unplug}
              label="Disconnect"
              variant="danger"
              onClick={() => setConfirm({ title: `Disconnect ${g.client_name}?`, run: () => del(mineOnly ? `/v1/me/oauth-grants/${g.id}` : b(g.brand_id, `/oauth-grants/${g.id}`)), reload })}
            />
          </div>
        ))}
      </div>
    ) : (
      <Empty icon={Link2} text="None" />
    );

  return (
    <div className="page">
      <h1>Connected apps</h1>
      <div className="grid cols-2">
        <Card title="Mine" icon={Link2}>
          <LoadState loading={mine.loading} error={mine.error}>
            {grantList(mine.data?.items, true, mine.reload)}
          </LoadState>
        </Card>
        {admin && (
          <Card title="Brand" icon={Building2}>
            <LoadState loading={brandGrants.loading} error={brandGrants.error}>
              {grantList(brandGrants.data?.items, false, brandGrants.reload)}
            </LoadState>
          </Card>
        )}
      </div>
      <div className="grid cols-2">
        {admin && (
          <Card title="MCP keys" icon={KeyRound} actions={<IconButton icon={Plus} label="New key" onClick={() => setNewKey(true)} />}>
            <LoadState loading={keys.loading} error={keys.error}>
              {keys.data?.items.length ? (
                <div className="list">
                  {keys.data.items.map((k) => (
                    <div className="item" key={k.id}>
                      <KeyRound size={16} className="muted" aria-hidden />
                      <div className="grow">
                        <div className="title">{k.name}</div>
                        <div className="faint">
                          <span className="mono">{k.prefix}…</span> · {fmtDate(k.last_used_at)}
                          {k.expires_at && (
                            <>
                              {" · "}
                              <Clock size={11} aria-label="Expires" /> {fmtDate(k.expires_at)}
                            </>
                          )}
                        </div>
                      </div>
                      <Chip tone={k.active ? "ok" : k.revoked_at ? "danger" : undefined}>{k.active ? "active" : k.revoked_at ? "revoked" : "expired"}</Chip>
                      {!k.revoked_at && (
                        <IconButton
                          icon={Unplug}
                          label="Revoke"
                          variant="danger"
                          onClick={() => setConfirm({ title: `Revoke ${k.name}?`, run: () => del(b(brandId, `/api-keys/${k.id}`)), reload: keys.reload })}
                        />
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <Empty icon={KeyRound} text="None" />
              )}
            </LoadState>
          </Card>
        )}
        {me?.is_superadmin && (
          <Card title="OAuth clients" icon={AppWindow} actions={<IconButton icon={Plus} label="New client" onClick={() => setNewClient(true)} />}>
            <LoadState loading={clients.loading} error={clients.error}>
              {clients.data?.items.length ? (
                <div className="list">
                  {clients.data.items.map((c) => (
                    <div className="item" key={c.client_id}>
                      <AppWindow size={16} className="muted" aria-hidden />
                      <div className="grow">
                        <div className="title">{c.name}</div>
                        <div className="faint">
                          <span className="mono">{c.client_id}</span> · {fmtDate(c.last_used_at)}
                        </div>
                      </div>
                      <Chip tone={c.created_via === "admin" ? "accent" : undefined}>{c.created_via}</Chip>
                      <Chip tone={c.disabled_at ? "danger" : c.active_grants ? "ok" : undefined}>{c.disabled_at ? "disabled" : c.active_grants}</Chip>
                      {!c.disabled_at && (
                        <IconButton
                          icon={Unplug}
                          label="Disable"
                          variant="danger"
                          onClick={() => setConfirm({ title: `Disable ${c.name}?`, run: () => del(`/v1/admin/oauth-clients/${c.client_id}`), reload: clients.reload })}
                        />
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <Empty icon={AppWindow} text="None" />
              )}
            </LoadState>
          </Card>
        )}
      </div>
      <Confirm
        open={!!confirm}
        title={confirm?.title ?? ""}
        body="Access stops within 30 seconds."
        confirm="Disconnect"
        tone="danger"
        onCancel={() => setConfirm(null)}
        onConfirm={async () => {
          const c = confirm;
          setConfirm(null);
          if (c && (await run(c.run, "Disconnected")) !== undefined) c.reload();
        }}
      />
      {admin && <NewKey open={newKey} brandId={brandId} onClose={() => setNewKey(false)} onDone={keys.reload} />}
      {me?.is_superadmin && <NewClient open={newClient} onClose={() => setNewClient(false)} onDone={clients.reload} />}
    </div>
  );
}

function SecretOnce({ value }: { value: string }) {
  const toast = useToast();
  return (
    <div className="row">
      <Field label="Shown once" readOnly value={value} className="grow mono" onFocus={(e) => e.target.select()} />
      <IconButton icon={Copy} label="Copy" onClick={() => navigator.clipboard.writeText(value).then(() => toast("Copied", "ok"))} />
    </div>
  );
}

function NewKey({ open, brandId, onClose, onDone }: { open: boolean; brandId: string; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: "Claude", access: "read" as "read" | "write", days: "90" });
  const [key, setKey] = useState("");
  const { run, busy } = useAction();
  const scopes = useLoad(open ? () => get<{ scopes: string[] }>("/v1/oauth/scopes") : null, [open]);
  const close = () => {
    setKey("");
    onClose();
  };
  return (
    <Drawer open={open} onClose={close} title="New MCP key">
      {key ? (
        <SecretOnce value={key} />
      ) : (
        <>
          <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <Seg label="Access" value={f.access} onChange={(access) => setF({ ...f, access })} options={[{ value: "read", label: "Read" }, { value: "write", label: "Read & write" }]} />
          <Field label="Expires in days" type="number" min={1} max={3650} value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} />
          <Button
            variant="primary"
            icon={KeyRound}
            busy={busy}
            disabled={!f.name || !scopes.data}
            onClick={async () => {
              const all = scopes.data?.scopes ?? [];
              const r = await run(() =>
                post<{ key?: string }>(b(brandId, "/api-keys"), {
                  name: f.name,
                  client_kind: "mcp",
                  scopes: f.access === "read" ? all.filter((s) => s.endsWith(".read")) : all,
                  ...(f.days ? { expires_in_days: Number(f.days) } : {}),
                }),
              );
              if (!r) return;
              onDone();
              if (isApprovalPending(r) || !r.key) close();
              else setKey(r.key);
            }}
          >
            Create
          </Button>
        </>
      )}
    </Drawer>
  );
}

function NewClient({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: "", redirect: "https://claude.ai/api/mcp/auth_callback", method: "client_secret_post" });
  const [created, setCreated] = useState<{ client_id: string; client_secret?: string } | null>(null);
  const { run, busy } = useAction();
  const close = () => {
    setCreated(null);
    onClose();
  };
  return (
    <Drawer open={open} onClose={close} title="New OAuth client">
      {created ? (
        <>
          <Field label="Client ID" readOnly value={created.client_id} className="mono" />
          {created.client_secret && <SecretOnce value={created.client_secret} />}
        </>
      ) : (
        <>
          <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <Field label="Redirect URI" value={f.redirect} onChange={(e) => setF({ ...f, redirect: e.target.value })} />
          <Select
            label="Client auth"
            value={f.method}
            onChange={(e) => setF({ ...f, method: e.target.value })}
            options={[
              { value: "client_secret_post", label: "Secret (post)" },
              { value: "client_secret_basic", label: "Secret (basic)" },
              { value: "none", label: "Public (PKCE only)" },
            ]}
          />
          <Button
            variant="primary"
            icon={Plus}
            busy={busy}
            disabled={!f.name || !f.redirect}
            onClick={async () => {
              const r = await run(() => post<{ client_id: string; client_secret?: string }>("/v1/admin/oauth-clients", { name: f.name, redirect_uris: [f.redirect], token_endpoint_auth_method: f.method }), "Created");
              if (r) {
                setCreated(r);
                onDone();
              }
            }}
          >
            Create
          </Button>
        </>
      )}
    </Drawer>
  );
}
