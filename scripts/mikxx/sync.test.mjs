// node --test scripts/mikxx/sync.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInput, toInput } from "./sync.mjs";
import { send } from "./send.mjs";

const collected = (features) => ({ modules: [{ moduleId: "web-dev", enabled: true, features }], tests: [], errors: [], kpis: {}, build: null });

test("counts, blockers and evidence carry over; a finalized claim does not", () => {
  const [m] = toInput(collected([
    { featureId: "a", tasks: { total: 3, completed: 1 }, pendingTaskIds: ["T 1"], blockers: ["waits"], finalizedAt: "2026-01-01" },
    { featureId: "b", tasks: { total: 2, completed: 2 }, evidence: [{ kind: "test", ref: "tests/x", at: null }], tests: { passed: 4, failed: 0, skipped: 0 } },
  ]), {}).modules;
  assert.equal(m.id, "website-development");
  assert.deepEqual(m.features, [{ id: "a", total: 3, completed: 1 }, { id: "b", total: 2, completed: 2 }]);
  assert.deepEqual([m.pendingTaskIds, m.blockers, m.evidence], [["T-1"], ["waits"], ["tests/x"]]);
  assert.deepEqual(m.tests, { passed: 4, failed: 0, skipped: 0, ranAt: null });
  assert.ok(!("finalize" in m));
});

test("impossible counts are refused and a module without records says so", () => {
  assert.throws(() => toInput(collected([{ featureId: "a", tasks: { total: 1, completed: 2 } }]), {}), /impossible/);
  const [m] = toInput(collected([]), {}).modules;
  assert.match(m.nextActions[0], /No machine-readable/);
  assert.equal(m.tests, null);
});

test("this project's real report passes the SDK's validation", async () => {
  assert.equal(send(await buildInput(), { dryRun: true }), 0);
});
