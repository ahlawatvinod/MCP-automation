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

const PAGES = [
  "/", "/approvals", "/conversations", "/contacts", "/knowledge", "/campaigns", "/social", "/ads", "/leads",
  "/workflows", "/workflows/new", "/runs", "/integrations", "/mcp", "/reports", "/brands", "/users", "/security", "/settings",
  "/ai", "/audit", "/connections", "/setup", "/admin",
];
const MOBILE = ["/", "/workflows", "/workflows/new", "/runs", "/integrations", "/approvals"];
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
      // Stream (the live counters endpoint is Server-Sent Events and never ends on its own).
      if (!r.body) return res.end();
      const reader = r.body.getReader();
      req.on("close", () => reader.cancel().catch(() => undefined));
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) break;
        res.write(Buffer.from(value!));
      }
      res.end();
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

// Browser globals used inside page.evaluate callbacks (they run in the page, not in Node).
declare const document: any; // eslint-disable-line @typescript-eslint/no-explicit-any
declare const window: any; // eslint-disable-line @typescript-eslint/no-explicit-any
const failures: string[] = [];
// The live stream keeps a request open, so "network idle" never comes: wait for loaders to finish instead.
async function settled(page: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
  await page.waitForLoadState("load");
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.querySelectorAll(".spin").length === 0, null, { timeout: 10_000 }).catch(() => undefined);
  await page.waitForTimeout(250);
}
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
    if (process.env.DEBUG_CHECK) console.log("page", p);
    await page.goto(base + p);
    await settled(page);
    if ((await page.locator("main, .content, header").count()) === 0) failures.push(`${p}: nothing rendered`);
    await page.screenshot({ path: join(shots, `${p === "/" ? "overview" : p.slice(1).replace(/\//g, "-")}.png`) });
  }

  // Night mode renders too.
  if (process.env.DEBUG_CHECK) console.log("step", 'Night mode renders too');
  current = "night mode";
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.goto(base + "/workflows");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await settled(page);
  await page.screenshot({ path: join(shots, "night-workflows.png") });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

  // Phone layout: the rail becomes a bottom bar and nothing may overflow sideways.
  if (process.env.DEBUG_CHECK) console.log("step", 'Phone layout:');
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await phone.goto(base + "/");
  await phone.evaluate((t: string) => sessionStorage.setItem("mikxx.session", t), admin.token);
  for (const p of MOBILE) {
    current = `mobile ${p}`;
    await phone.goto(base + p);
    await settled(phone);
    const overflow = await phone.evaluate(() => {
      const main = document.querySelector(".main");
      return Math.max(document.documentElement.scrollWidth - window.innerWidth, main ? main.scrollWidth - main.clientWidth : 0);
    });
    if (overflow > 2) {
      const culprits = await phone.evaluate(() =>
        [...document.querySelectorAll(".main *")]
          .filter((el: any) => el.getBoundingClientRect().right > window.innerWidth + 1 && !el.closest(".table, .seg, pre"))
          .slice(0, 4)
          .map((el: any) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ").join(".")} → ${Math.round(el.getBoundingClientRect().right)}px`),
      );
      failures.push(`${current}: page is ${overflow}px wider than the screen (${culprits.join("; ")})`);
    }
    await phone.screenshot({ path: join(shots, `mobile-${p === "/" ? "overview" : p.slice(1).replace(/\//g, "-")}.png`) });
  }
  await phone.close();

  // Builder: create a custom workflow in the UI, see it in the dashboard, enable it (superadmin) and run it.
  if (process.env.DEBUG_CHECK) console.log("step", 'Builder: create');
  current = "/workflows/new (create)";
  await page.goto(base + "/workflows/new");
  await settled(page);
  await page.getByRole("radio", { name: "Daily report" }).click();
  await page.waitForSelector("text=Valid", { timeout: 5_000 }).catch(() => failures.push(`${current}: template not valid`));
  await page.getByRole("button", { name: /create draft/i }).click();
  await page.waitForURL(/\/workflows\/CW-\d{4}$/, { timeout: 10_000 }).catch(() => failures.push(`${current}: did not open the new workflow`));
  await settled(page);
  const cw = await h.owner.query("SELECT id, status, created_via FROM custom_workflows WHERE brand_id = $1", [brandId]);
  if (cw.rows.length !== 1 || cw.rows[0].created_via !== "dashboard") failures.push(`${current}: expected 1 dashboard-created custom workflow, found ${JSON.stringify(cw.rows)}`);
  current = "/workflows/:id (enable + run)";
  await page.getByRole("button", { name: /^enable$/i }).click();
  await page.waitForSelector("button:has-text('Run now')", { timeout: 10_000 }).catch(() => failures.push(`${current}: not enabled`));
  await page.getByRole("button", { name: /run now/i }).click();
  await page.locator(".drawer").getByRole("button", { name: /^run$/i }).click();
  await page.waitForTimeout(800);
  const cr = await h.owner.query("SELECT count(*)::int AS n FROM workflow_runs WHERE brand_id = $1 AND workflow_id = $2", [brandId, cw.rows[0]?.id ?? "-"]);
  if (cr.rows[0].n !== 1) failures.push(`${current}: expected 1 run, found ${cr.rows[0].n}`);
  await page.screenshot({ path: join(shots, "builder-enabled.png") });
  current = "/workflows (custom listed)";
  await page.goto(base + "/workflows");
  await settled(page);
  if ((await page.locator(`text=${cw.rows[0]?.id}`).count()) === 0) failures.push(`${current}: custom workflow missing from the dashboard`);

  // Direct connector settings: save SMTP settings from the Integrations page (no secret, no call).
  current = "/integrations (SMTP settings)";
  await page.goto(base + "/integrations");
  await settled(page);
  await page.locator(".card", { has: page.getByText("SMTP email", { exact: true }) }).getByRole("button", { name: "Settings" }).click();
  const drawer = page.locator(".drawer");
  await drawer.getByLabel("SMTP host").fill("mail.example.com");
  await drawer.getByLabel("Port").fill("587");
  await drawer.getByLabel("Security").selectOption("starttls");
  await drawer.getByLabel("Username").fill("ops@example.com");
  await drawer.getByLabel("Sender address").fill("ops@example.com");
  await drawer.getByLabel("Test recipients (comma separated)").fill("qa@example.com");
  await drawer.getByRole("button", { name: /^save$/i }).click();
  await page.waitForTimeout(800);
  const smtp = await h.owner.query("SELECT config FROM integrations WHERE brand_id = $1 AND provider = 'smtp'", [brandId]);
  if (smtp.rows[0]?.config?.host !== "mail.example.com" || smtp.rows[0]?.config?.test_recipients?.[0] !== "qa@example.com") failures.push(`${current}: settings not saved (${JSON.stringify(smtp.rows[0]?.config ?? null)})`);
  await page.screenshot({ path: join(shots, "integrations-smtp-settings.png") });
  await page.keyboard.press("Escape");

  // OAuth connector: Sheets settings save; Connect stays disabled with no platform OAuth app.
  current = "/integrations (Google Sheets settings)";
  await page.locator(".card", { has: page.getByText("Google Sheets", { exact: true }) }).getByRole("button", { name: "Settings" }).click();
  const gs = page.locator(".drawer");
  if (!(await gs.getByRole("button", { name: "Connect account" }).isDisabled())) failures.push(`${current}: Connect account enabled without an OAuth app`);
  await gs.getByLabel("Spreadsheet ID").fill("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789");
  await gs.getByLabel("Tab name").fill("Leads");
  await gs.getByRole("button", { name: /^save$/i }).click();
  await page.waitForTimeout(800);
  const sheet = await h.owner.query("SELECT config FROM integrations WHERE brand_id = $1 AND provider = 'google_sheets'", [brandId]);
  if (sheet.rows[0]?.config?.sheet_name !== "Leads") failures.push(`${current}: settings not saved (${JSON.stringify(sheet.rows[0]?.config ?? null)})`);
  await page.screenshot({ path: join(shots, "integrations-sheets-settings.png") });
  await page.keyboard.press("Escape");

  // The one write a person does most from the dashboard here: run an enabled workflow.
  if (process.env.DEBUG_CHECK) console.log("step", 'The one write a person');
  current = "/workflows (run now)";
  await page.goto(base + "/workflows");
  await settled(page);
  await page.click("text=MX-001");
  await page.getByRole("radio", { name: "Config" }).click();
  const run = page.getByRole("button", { name: /run now/i });
  if (await run.first().waitFor({ timeout: 5_000 }).then(() => true, () => false)) {
    await run.first().click();
    await page.waitForTimeout(800);
    const { rows } = await h.owner.query("SELECT count(*)::int AS n FROM workflow_runs WHERE brand_id = $1 AND workflow_id = 'MX-001'", [brandId]);
    if (rows[0].n !== 1) failures.push(`${current}: expected 1 queued run, found ${rows[0].n}`);
  } else failures.push(`${current}: no Run now button for enabled MX-001`);
} finally {
  if (process.env.DEBUG_CHECK) console.log("closing");
  await browser.close();
  web.closeAllConnections();
  web.close();
  await h.close();
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(`dashboard: ${PAGES.length} pages + night mode + ${MOBILE.length} phone pages rendered against the real API with no errors; builder created, enabled and ran a custom workflow; Run now queued a catalog run; SMTP and Google Sheets settings saved from the Integrations page. Screenshots: reports/screens/`);
