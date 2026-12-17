import { Bot, Building2, Check, Link2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ApiError, get, post } from "../api.ts";
import { Button, Card, Chip, Empty, LoadState, Select, Switch, useAction, useLoad } from "../ui.tsx";

interface ConsentRequest {
  id: string;
  client: { id: string; name: string; created_via: string; redirect_host: string };
  resource: string;
  requested_scopes: string[];
  offline_access: boolean;
  brands: { brand_id: string; name: string; slug: string; role: string; grantable: string[] }[];
}

export const scopeLabel = (s: string) => s.replace("_", " ").replace(".", " · ");

/** OAuth consent: an app (Claude) asks to act for the signed-in person on one brand. */
export function ConnectPage() {
  const [params] = useSearchParams();
  const id = params.get("request") ?? "";
  const req = useLoad(() => get<ConsentRequest>(`/v1/oauth/requests/${id}`), [id]);
  const { run, busy } = useAction();
  const [brandId, setBrandId] = useState("");
  const [picked, setPicked] = useState<string[]>([]);

  const usable = useMemo(() => req.data?.brands.filter((b) => b.grantable.length > 0) ?? [], [req.data]);
  const brand = usable.find((b) => b.brand_id === brandId);
  useEffect(() => {
    if (!brandId && usable[0]) setBrandId(usable[0].brand_id);
  }, [usable, brandId]);
  useEffect(() => setPicked(brand?.grantable ?? []), [brand]);

  const go = (r: { redirect_to: string } | undefined) => r && window.location.assign(r.redirect_to);
  const closed = req.error instanceof ApiError && [404, 409, 410].includes(req.error.status);

  return (
    <div className="page" style={{ maxWidth: 620, margin: "0 auto" }}>
      <Card title={req.data?.client.name ?? "Connect"} icon={Bot} actions={req.data && <Chip icon={Link2}>{req.data.client.redirect_host}</Chip>}>
        {closed ? (
          <Empty icon={X} text={req.error!.status === 410 ? "Expired. Start again from Claude." : req.error!.status === 409 ? "Already answered" : "Link not valid"} />
        ) : (
          <LoadState loading={req.loading} error={req.error}>
            {req.data && !usable.length && <Empty icon={Building2} text="No brand access" />}
            {req.data && usable.length > 0 && (
              <>
                <Select label="Brand" value={brandId} onChange={(e) => setBrandId(e.target.value)} options={usable.map((b) => ({ value: b.brand_id, label: `${b.name} · ${b.role.replace("_", " ")}` }))} />
                <div className="grid cols-2" style={{ gap: 6 }}>
                  {brand?.grantable.map((s) => (
                    <Switch key={s} label={scopeLabel(s)} checked={picked.includes(s)} onChange={(v) => setPicked(v ? [...picked, s] : picked.filter((x) => x !== s))} />
                  ))}
                </div>
                {req.data.offline_access && <span className="faint">Stays connected until you disconnect it.</span>}
              </>
            )}
            {req.data && (
              <div className="row end">
                <Button icon={X} busy={busy} onClick={async () => go(await run(() => post<{ redirect_to: string }>(`/v1/oauth/requests/${id}/deny`), "Denied"))}>
                  Deny
                </Button>
                <Button
                  variant="primary"
                  icon={Check}
                  busy={busy}
                  disabled={!brand || picked.length === 0}
                  onClick={async () => go(await run(() => post<{ redirect_to: string }>(`/v1/oauth/requests/${id}/approve`, { brand_id: brandId, scopes: picked }), "Connected"))}
                >
                  Allow
                </Button>
              </div>
            )}
          </LoadState>
        )}
      </Card>
    </div>
  );
}
