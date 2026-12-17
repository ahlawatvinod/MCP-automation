import { Building2, ListChecks, Server } from "lucide-react";
import { b, get } from "../api.ts";
import { useSession } from "../session.tsx";
import { Chip, Empty, LoadState, useLoad } from "../ui.tsx";
import { SetupCard } from "./setup/SetupCard.tsx";
import type { SetupList } from "./setup/types.ts";

function Progress({ done, total }: { done: number; total: number }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="row" style={{ gap: 10, minWidth: 220 }}>
      <div
        role="progressbar"
        aria-label="Setup progress"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        style={{ flex: 1, height: 8, borderRadius: 999, background: "var(--surface-3)", overflow: "hidden" }}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: "var(--accent)", transition: "width 200ms" }} />
      </div>
      <Chip tone={done === total && total > 0 ? "ok" : "info"}>
        {done}/{total}
      </Chip>
    </div>
  );
}

function Section({ icon: Icon, title, data, base, reload }: { icon: typeof Server; title: string; data: SetupList; base: string; reload: () => void }) {
  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="row">
        <Icon size={18} className="muted" aria-hidden />
        <h2 style={{ flex: 1 }}>{title}</h2>
        <Progress {...data.progress} />
      </div>
      <div className="grid cols-2" style={{ alignItems: "start" }}>
        {data.items.map((i) => (
          <SetupCard key={i.id} item={i} base={base} onChanged={reload} />
        ))}
      </div>
    </section>
  );
}

/** Integration setup wizard: platform items (superadmin) then the selected brand's items. */
export function SetupPage() {
  const { me, brand, brandId } = useSession();
  const sa = !!me?.is_superadmin;
  const platform = useLoad(sa ? () => get<SetupList>("/v1/admin/setup") : null, [sa]);
  const brandSetup = useLoad(brandId ? () => get<SetupList>(b(brandId, "/setup")) : null, [brandId]);
  const parts = [platform.data?.progress, brandSetup.data?.progress].filter(Boolean) as { done: number; total: number }[];
  const overall = parts.reduce((a, p) => ({ done: a.done + p.done, total: a.total + p.total }), { done: 0, total: 0 });
  const noBrandAccess = brandSetup.error?.status === 403;

  return (
    <div className="page">
      <div className="row">
        <h1 style={{ flex: 1 }}>Setup</h1>
        <Progress {...overall} />
      </div>
      {sa && (
        <LoadState loading={platform.loading && !platform.data} error={platform.error}>
          {platform.data && <Section icon={Server} title="Platform" data={platform.data} base="/v1/admin/setup" reload={platform.reload} />}
        </LoadState>
      )}
      {brandId &&
        (noBrandAccess ? (
          <Empty icon={ListChecks} text="No setup access for this brand" />
        ) : (
          <LoadState loading={brandSetup.loading && !brandSetup.data} error={brandSetup.error}>
            {brandSetup.data && <Section icon={Building2} title={brand?.name ?? "Brand"} data={brandSetup.data} base={b(brandId, "/setup")} reload={brandSetup.reload} />}
          </LoadState>
        ))}
    </div>
  );
}
