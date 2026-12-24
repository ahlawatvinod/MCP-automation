/*
 * Request-handler adapters: standard Request in, Response out, so the same
 * code serves a Next.js App Router route, Bun, Deno or Hono. Node runtime.
 *
 *   // app/api/mikxx/sync/route.ts
 *   export const GET = syncHandler({ collect, dataDir: ".data" });
 *
 *   // app/api/mikxx/ping/route.ts (only if the Super Admin set a ping URL)
 *   export const POST = pingHandler({ path: "/api/mikxx/ping", onPing: () => runMyActions() });
 */
import { settingsFromEnv, verifyPing } from "./index.js";
import { runSync } from "./node.js";
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
function bearerMatches(header, secret) {
    if (!secret || secret.length < 16 || !header?.startsWith("Bearer "))
        return false;
    const a = header.slice(7).trim();
    if (a.length !== secret.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= a.charCodeAt(i) ^ secret.charCodeAt(i);
    return diff === 0;
}
/** A cron endpoint that runs one sync. Needs `Authorization: Bearer $MIKXX_CRON_SECRET`. */
export function syncHandler(opts) {
    return async (req) => {
        const env = opts.env ?? process.env;
        if (!bearerMatches(req.headers.get("authorization"), env.MIKXX_CRON_SECRET))
            return json(401, { error: "Unauthorized." });
        const lines = await runSync(opts.collect, { dataDir: opts.dataDir, siteVersion: opts.siteVersion, env });
        return json(200, { ok: true, lines });
    };
}
/** Receives mikxx.com's signed "requests waiting" ping. The body is ignored beyond its signature. */
export function pingHandler(opts) {
    return async (req) => {
        const { settings } = settingsFromEnv(opts.env ?? process.env);
        if (!settings)
            return json(503, { error: "MIKXX not configured." });
        const body = await req.text();
        if (body.length > 4096 || !(await verifyPing(req.headers, opts.path, body, settings.secret)))
            return json(401, { error: "Invalid ping." });
        // Fetch and check requests in the background; mikxx.com doesn't wait for them.
        void opts.onPing().catch(() => { });
        return json(202, { ok: true });
    };
}
