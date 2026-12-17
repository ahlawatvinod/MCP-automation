import { one, platformSetting } from "../../db.ts";
import { badRequest } from "../../errors.ts";
import { registerSetupItem, type SetupItem } from "../setup.ts";

/** Read-only summary of the platform's safety switches. Live mode has its own two-person flow (Admin). */
const liveSafetyItem: SetupItem = {
  id: "live-safety",
  scope: "platform",
  group: "platform",
  title: "Live safety",
  order: 90,
  informational: true,
  actions: () => [],
  async status(ctx) {
    const live = (await platformSetting(ctx.tx, "live_mode", false)) === true;
    const paused = (await platformSetting(ctx.tx, "outbound_paused", false)) === true;
    const transport = ctx.deps.config.OUTBOUND_TRANSPORT;
    const brands = await one<{ n: number }>(ctx.tx, "SELECT count(DISTINCT brand_id)::int AS n FROM integrations WHERE activation_state = 'live'");
    const n = brands?.n ?? 0;
    return {
      state: live ? "connected" : "in_progress",
      summary: `${live ? "Live mode ON" : "Sandbox (live mode off)"} · transport ${transport}${paused ? " · outbound paused" : ""} · ${n} brand(s) with live integrations`,
      masked: { live_mode: String(live), outbound_paused: String(paused), outbound_transport: transport, brands_live: String(n) },
      last_test_at: null,
      last_sync_at: null,
      error: null,
      permissions: null,
    };
  },
  async run(_ctx, action) {
    throw badRequest(`Live safety is read-only (${action})`);
  },
};

registerSetupItem(liveSafetyItem);
