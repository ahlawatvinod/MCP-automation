import type { ProgressData } from "./contracts.ts";
/** A cron endpoint that runs one sync. Needs `Authorization: Bearer $MIKXX_CRON_SECRET`. */
export declare function syncHandler(opts: {
    collect: () => Promise<Omit<ProgressData, "sync" | "sdkVersion">>;
    dataDir: string;
    siteVersion?: string;
    env?: Record<string, string | undefined>;
}): (req: Request) => Promise<Response>;
/** Receives mikxx.com's signed "requests waiting" ping. The body is ignored beyond its signature. */
export declare function pingHandler(opts: {
    path: string;
    onPing: () => Promise<unknown>;
    env?: Record<string, string | undefined>;
}): (req: Request) => Promise<Response>;
