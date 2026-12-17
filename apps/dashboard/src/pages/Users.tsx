import { Shield, UserCog, Users } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { b, get, put } from "../api.ts";
import { can, useBrand, useSession } from "../session.tsx";
import { Card, Chip, Empty, LoadState, Select, useAction, useLoad } from "../ui.tsx";

const ROLES = ["viewer", "operator", "approver", "brand_admin"];

/** Brand members and roles. A role change by a brand admin goes through approval; the superadmin applies directly. */
export function UsersPage() {
  const brandId = useBrand();
  const { me, role } = useSession();
  const admin = can(role, "admin");
  const { run, busy } = useAction();
  const [editing, setEditing] = useState<string | null>(null);
  const m = useLoad(brandId ? () => get<{ items: any[] }>(b(brandId, "/members")) : null, [brandId]);
  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Users</h1>
        {me?.is_superadmin && (
          <Link to="/admin" className="icon-btn" aria-label="All users (admin)" data-tip="All users">
            <Shield size={18} aria-hidden />
          </Link>
        )}
      </div>
      <Card title="Members" icon={Users}>
        <LoadState loading={m.loading} error={m.error}>
          {m.data?.items.length ? (
            <div className="list">
              {m.data.items.map((u) => (
                <div className="item" key={u.user_id}>
                  <div className="grow">
                    <div className="title">{u.name || u.email}</div>
                    <div className="faint">{u.email}</div>
                  </div>
                  {admin && editing === u.user_id ? (
                    <Select
                      label="Role"
                      compact
                      value={u.role}
                      disabled={busy}
                      onChange={async (e) => {
                        const r = await run(() => put(b(brandId, "/members"), { user_id: u.user_id, role: e.target.value }), "Role changed");
                        setEditing(null);
                        if (r) m.reload();
                      }}
                      options={ROLES}
                    />
                  ) : (
                    <Chip>{u.role.replace("_", " ")}</Chip>
                  )}
                  {admin && u.user_id !== me?.id && editing !== u.user_id && (
                    <button type="button" className="icon-btn" aria-label={`Change role of ${u.email}`} onClick={() => setEditing(u.user_id)}>
                      <UserCog size={16} aria-hidden />
                    </button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <Empty icon={Users} text="No members" />
          )}
        </LoadState>
        <span className="faint">Role changes need another admin's approval unless made by the superadmin.</span>
      </Card>
    </div>
  );
}
