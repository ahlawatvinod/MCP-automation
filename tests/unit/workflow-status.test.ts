import { describe, expect, it } from "vitest";
import { classify, liveStatus } from "../../scripts/workflow-status.ts";

describe("per-workflow status", () => {
  it("classifies engine outcomes without counting a stop as a failure or a crash as a pass", () => {
    expect(classify({ id: "MX-1", status: "succeeded", code: null, message: null }).status).toBe("passed");
    expect(classify({ id: "MX-1", status: "blocked", code: "policy.integration_disabled", message: null }).status).toBe("guarded");
    expect(classify({ id: "MX-1", status: "waiting", code: null, message: null }).status).toBe("guarded");
    expect(classify({ id: "MX-1", status: "failed", code: "conflict", message: "draft" }).status).toBe("precondition");
    expect(classify({ id: "MX-1", status: "failed", code: "internal", message: "500" }).status).toBe("failed");
    expect(classify({ id: "MX-1", status: "failed", code: "input.invalid", message: "x" }).status).toBe("failed");
    expect(classify(undefined).status).toBe("not_run");
  });

  it("marks a workflow live-verified only when every check for its providers passed", () => {
    const passed = { ok: true, status: "passed" };
    const skipped = { ok: false, status: "skipped" };
    expect(liveStatus(["internal"], {}).status).toBe("not_needed");
    expect(liveStatus(["anthropic"], { "anthropic.reply": skipped })).toEqual({ status: "not_verified", missing: ["anthropic.reply"] });
    expect(liveStatus(["anthropic"], { "anthropic.reply": passed }).status).toBe("verified");
    // One passed provider is not enough when the workflow also uses another.
    expect(liveStatus(["anthropic", "whatsapp"], { "anthropic.reply": passed, "whatsapp.templates_list": passed }).missing).toEqual(["whatsapp.send_test"]);
    // A result that claims ok without the passed status does not count.
    expect(liveStatus(["anthropic"], { "anthropic.reply": { ok: true, status: "skipped" } }).status).toBe("not_verified");
  });
});
