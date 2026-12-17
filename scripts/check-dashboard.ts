/**
 * Dashboard check against the REAL API (no mocked responses): starts the Fastify app on the
 * test database, serves apps/dashboard/dist, signs in through the form as a seeded superadmin,
 * opens every page and fails on page errors, console errors or any API response >= 400.
 * Screenshots go to reports/screens/. Meta and Claude are offline fakes, as in the tests.
 *
 * Usage: npm run build -w @mikxx/dashboard && tsx scripts/check-dashboard.ts
 * Needs: the test database (TEST_DATABASE_OWNER_URL, migrated by `npm test`) and Playwright.
 */
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { addMember, bearer, createBrand, createUser, resetDb, startHarness } from "../tests/integration/harness.ts";

// Playwright is not a project dependency (it brings its own browser); resolve the installed one.
const { chromium } = createRequire(import.meta.url)("playwright") as { chromium: { launch(): Promise<any> } }; // eslint-disable-line @typescript-eslint/no-explicit-any

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "apps/dashboard/dist");
const shots = join(root, "reports/screens");
if (!existsSync(join(dist, "index.html"))) throw new Error("Build the dashboard first: npm run build -w @mikxx/dashboard");
mkdirSync(shots, { recursive: true });

const PAGES = ["/", "/approvals", "/conversations", "/contacts", "/knowledge", "/campaigns", "/social", "/ads", "/leads", "/workflows", "/integrations", "/ai", "/audit", "/connections", "/setup", "/admin"];
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json" };

const h = await startHarness();
await resetDb(h.owner);
const admin = await createUser(h, "admin@check.test", { superadmin: true });
const brandId = await createBrand(h, "check");
await addMember(h, admin.id, brandId, "brand_admin");
const sync = await h.app.inject({ method: "POST", url: "/v1/admin/workflows/sync", headers: bearer(admin.token), payload: {} });
if (sync.statusCode !== 200) throw new Error(`catalog sync ${sync.statusCode}: ${sync.body}`);
await h.owner.query("INSERT INTO workflow_configs (brand_id, workflow_id, enabled) VALUES ($1,'MX-001',true)", [brandId]);
await h.app.listen({ port: 0, host: "127.0.0.1" });
const apiPort = (h.app.server.address() as AddressInfo).port;

// Static dashboard + same-origin proxy to the API, as Caddy does in production.
const web = createServer((req, res) => {
  const url = req.url ?? "/";
  if (/^\/(v1|readyz|healthz)\b/.test(url)) {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const r = await fetch(`http://127.0.0.1:${apiPort}${url}`, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "connection", "content-length"].includes(k)) as [string, string][]),
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await r.arrayBuffer()));
    });
    return;
  }
  let file = join(dist, decodeURIComponent(url.split("?")[0]!));
  if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, "index.html");
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;

const failures: string[] = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 1 });
  let current = "/signin";
  page.on("pageerror", (e: Error) => failures.push(`${current}: page error: ${e.message}`));
  page.on("console", (m: { type(): string; text(): string }) => m.type() === "error" && !m.text().includes("Failed to load resource") && failures.push(`${current}: console: ${m.text()}`));
  page.on("response", (r: { url(): string; status(): number; request(): { method(): string } }) => {
    const u = new URL(r.url());
    if (/^\/(v1|readyz|healthz)/.test(u.pathname) && r.status() >= 400) failures.push(`${current}: ${r.request().method()} ${u.pathname} -> ${r.status()}`);
  });

  await page.goto(base + "/");
  await page.fill("input[type=email]", admin.email);
  await page.fill("input[type=password]", admin.password);
  await page.click("button[type=submit]");
  await page.waitForSelector("header", { timeout: 10_000 });

  for (const p of PAGES) {
    current = p;
    await page.goto(base + p);
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(300);
    if ((await page.locator("main, .content, header").count()) === 0) failures.push(`${p}: nothing rendered`);
    await page.screenshot({ path: join(shots, `${p === "/" ? "overview" : p.slice(1)}.png`) });
  }

  // The one write a person does most from the dashboard here: run an enabled workflow.
  current = "/workflows (run now)";
  await page.goto(base + "/workflows");
  await page.waitForLoadState("networkidle");
  await page.click("text=MX-001");
  await page.getByRole("radio", { name: "Config" }).click();
  const run = page.getByRole("button", { name: /run now/i });
  if (await run.first().waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
    await run.first().click();
    await page.waitForLoadState("networkidle");
    const { rows } = await h.owner.query("SELECT count(*)::int AS n FROM workflow_runs WHERE brand_id = $1 AND workflow_id = 'MX-001'", [brandId]);
    if (rows[0].n !== 1) failures.push(`${current}: expected 1 queued run, found ${rows[0].n}`);
  } else failures.push(`${current}: no Run now button for enabled MX-001`);
} finally {
  await browser.close();
  web.close();
  await h.close();
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`dashboard: ${PAGES.length} pages rendered against the real API with no errors; Run now queued a run. Screenshots: reports/screens/`);
