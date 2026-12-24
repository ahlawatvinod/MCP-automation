#!/usr/bin/env node
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
/*
 * `node mikxx/sdk/mikxx-sdk/cli.js [--dry-run | --check]`, run from the
 * website's root. Reads mikxx.config.json, imports the website's own
 * collector, and syncs with mikxx.com (or, with --check, only validates and
 * exits 1 if the report would be refused).
 *
 * mikxx.config.json:
 *   { "collector": "mikxx/collect.mjs", "dataDir": ".mikxx" }
 * The collector's default export is
 *   async (sdk) => ({ modules, repository, build, deployment, tests, errors, costs, usage, kpis })
 * where `sdk` carries the helpers below. It reads the website's own records;
 * a figure that wasn't measured is null, never a guess.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SDK_VERSION, emptySyncState, feature, moduleInfo, planSync, summarizeProgress, validateProgress } from "./index.js";
import { gitInfo, readJson, runSync, testRunFromJson } from "./node.js";
export async function main(argv, cwd = process.cwd()) {
    const config = JSON.parse(await readFile(join(cwd, "mikxx.config.json"), "utf8"));
    const at = (p) => (isAbsolute(p) ? p : join(cwd, p));
    const mod = await import(__rewriteRelativeImportExtension(pathToFileURL(at(config.collector)).href));
    let siteVersion;
    try {
        siteVersion = JSON.parse(await readFile(join(cwd, "package.json"), "utf8")).version;
    }
    catch {
        siteVersion = undefined;
    }
    const helpers = { cwd, feature, moduleInfo, gitInfo: () => gitInfo(cwd), readJson: (p) => readJson(at(p)), testRunFromJson: (p, suite) => testRunFromJson(at(p), suite) };
    const collect = () => mod.default(helpers);
    if (argv.includes("--check")) {
        const plan = planSync(await collect(), emptySyncState(), new Date());
        const errors = validateProgress(plan.data);
        const s = summarizeProgress(plan.data);
        console.log(`MIKXX SDK ${SDK_VERSION}: ${s.modules.enabled} modules (${s.modules.connected} verified), ${s.tasks.completed}/${s.tasks.total} tasks, ${s.features.FINALIZED} finalized.`);
        for (const e of errors)
            console.error(`invalid: ${e}`);
        return errors.length ? 1 : 0;
    }
    const lines = await runSync(collect, { dataDir: at(config.dataDir ?? ".mikxx"), siteVersion, dryRun: argv.includes("--dry-run") });
    for (const l of lines)
        console.log(l);
    return 0;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    // exitCode, not exit(): exit() can cut off output still being written to a pipe.
    main(process.argv.slice(2)).then((code) => {
        process.exitCode = code;
    }, (e) => {
        console.error(`mikxx: ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
    });
}
