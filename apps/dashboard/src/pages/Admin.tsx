import { Building2, OctagonPause, Plus, Radio, ShieldAlert, UserPlus, Users } from "lucide-react";
import { useState } from "react";
import { get, post } from "../api.ts";
import { useSession } from "../session.tsx";
import { Button, Card, Chip, Confirm, Drawer, Empty, Field, IconButton, LoadState, Status, Switch, TextArea, fmtDate, useAction, useLoad } from "../ui.tsx";

export function AdminPage() {
  const { refresh } = useSession();
  const { run, busy } = useAction();
  const [pauseTo, setPauseTo] = useState<boolean | null>(null);
  const [just, setJust] = useState("");
  const [addUser, setAddUser] = useState(false);
  const [addBrand, setAddBrand] = useState(false);
  const settings = useLoad(() => get<any>("/v1/admin/settings"), []);
  const users = useLoad(() => get<{ items: any[] }>("/v1/admin/users"), []);
  const brands = useLoad(() => get<{ items: any[] }>("/v1/brands"), []);
  const s = settings.data ?? {};
  const paused = !!(s.outbound_paused ?? s.settings?.outbound_paused);
  const live = !!(s.live_mode ?? s.settings?.live_mode);

  return (
    <div className="page">
      <h1>Admin</h1>
      <div className="grid cols-2">
        <Card title="Emergency pause" icon={OctagonPause}>
          <LoadState loading={settings.loading} error={settings.error}>
            <div className="row">
              <Switch label="Pause all outbound" checked={paused} onChange={(v) => setPauseTo(v)} />
              <Chip tone={paused ? "danger" : "ok"}>{paused ? "Paused" : "Running"}</Chip>
            </div>
            <span className="faint">Stops every message, campaign and ad change on all brands at once.</span>
          </LoadState>
        </Card>
        <Card title="Live mode" icon={Radio}>
          <LoadState loading={settings.loading} error={settings.error}>
            <div className="row">
              <Chip tone={live ? "ok" : "info"}>{live ? "Live" : "Sandbox"}</Chip>
            </div>
            <TextArea label="Justification" rows={3} value={just} onChange={(e) => setJust(e.target.value)} />
            <div className="row end">
              <Button
                variant={live ? "danger" : "primary"}
                icon={ShieldAlert}
                busy={busy}
                disabled={just.trim().length < 10}
                onClick={async () => {
                  if (await run(() => post("/v1/admin/live-mode", { enabled: !live, justification: just.trim() }))) {
                    setJust("");
                    settings.reload();
                  }
                }}
              >
                {live ? "Request sandbox" : "Request live"}
              </Button>
            </div>
            <span className="faint">Needs two approvers, one a superadmin.</span>
          </LoadState>
        </Card>
      </div>
      <div className="grid cols-2">
        <Card title="Users" icon={Users} actions={<IconButton icon={UserPlus} label="New user" onClick={() => setAddUser(true)} />}>
          <LoadState loading={users.loading} error={users.error}>
            {users.data?.items.length ? (
              <div className="list">
                {users.data.items.map((u) => (
                  <div className="item" key={u.id}>
                    <div className="grow">
                      <div className="title">{u.name ?? u.email}</div>
                      <div className="faint">
                        {u.email} · {fmtDate(u.last_login_at ?? u.created_at)}
                      </div>
                    </div>
                    {u.is_superadmin && <Chip tone="accent">superadmin</Chip>}
                    {u.status && <Status value={u.status} />}
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={Users} text="No users" />
            )}
          </LoadState>
        </Card>
        <Card title="Brands" icon={Building2} actions={<IconButton icon={Plus} label="New brand" onClick={() => setAddBrand(true)} />}>
          <LoadState loading={brands.loading} error={brands.error}>
            {brands.data?.items.length ? (
              <div className="list">
                {brands.data.items.map((x) => (
                  <div className="item" key={x.id}>
                    <div className="grow">
                      <div className="title">{x.name}</div>
                      <div className="faint mono">{x.slug}</div>
                    </div>
                    <Status value={x.status} />
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon={Building2} text="No brands" />
            )}
          </LoadState>
        </Card>
      </div>
      <Confirm
        open={pauseTo !== null}
        title={pauseTo ? "Pause all outbound?" : "Resume outbound?"}
        body={pauseTo ? "Nothing will be sent on any brand until resumed." : "Queued, approved sends may go out."}
        confirm={pauseTo ? "Pause" : "Resume"}
        tone={pauseTo ? "danger" : "primary"}
        onCancel={() => setPauseTo(null)}
        onConfirm={async () => {
          const v = pauseTo;
          setPauseTo(null);
          if (await run(() => post("/v1/admin/outbound-pause", { paused: v }), v ? "Outbound paused" : "Outbound resumed")) settings.reload();
        }}
      />
      <NewUser open={addUser} onClose={() => setAddUser(false)} onDone={users.reload} />
      <NewBrand open={addBrand} onClose={() => setAddBrand(false)} onDone={() => (brands.reload(), refresh())} />
    </div>
  );
}

function NewUser({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ email: "", name: "", password: "", is_superadmin: false });
  const { run, busy } = useAction();
  const close = () => {
    setF({ email: "", name: "", password: "", is_superadmin: false });
    onClose();
  };
  return (
    <Drawer open={open} onClose={close} title="New user">
      <Field label="Email" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
      <Field label="Password (12+)" type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
      <Switch label="Superadmin" checked={f.is_superadmin} onChange={(v) => setF({ ...f, is_superadmin: v })} />
      <Button
        variant="primary"
        icon={UserPlus}
        busy={busy}
        disabled={!f.email || f.password.length < 12}
        onClick={async () => {
          if (await run(() => post("/v1/admin/users", f), "Created")) {
            onDone();
            close();
          }
        }}
      >
        Create
      </Button>
    </Drawer>
  );
}

function NewBrand({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: "", slug: "", website_url: "" });
  const { run, busy } = useAction();
  return (
    <Drawer open={open} onClose={onClose} title="New brand">
      <Field label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value, slug: f.slug || "" })} />
      <Field label="Slug" value={f.slug} onChange={(e) => setF({ ...f, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") })} />
      <Field label="Website" value={f.website_url} onChange={(e) => setF({ ...f, website_url: e.target.value })} />
      <Button
        variant="primary"
        icon={Plus}
        busy={busy}
        disabled={!f.name || !f.slug}
        onClick={async () => {
          if (await run(() => post("/v1/brands", { name: f.name, slug: f.slug, website_url: f.website_url || undefined }), "Created")) {
            onDone();
            onClose();
            setF({ name: "", slug: "", website_url: "" });
          }
        }}
      >
        Create
      </Button>
    </Drawer>
  );
}
