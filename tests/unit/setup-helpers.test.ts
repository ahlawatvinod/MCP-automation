import { describe, expect, it } from "vitest";
import { errorInfo, permissionDiff, redact, testedState } from "../../apps/api/src/services/setup-items/common.ts";
import { maskId } from "../../apps/api/src/services/setup.ts";

describe("setup wizard helpers", () => {
  it("masks ids to the last four characters", () => {
    expect(maskId("123456789012")).toBe("…9012");
    expect(maskId("12")).toBe("…12");
    expect(maskId(null)).toBe("");
  });

  it("redacts every occurrence of a secret and caps the length", () => {
    expect(redact("token EAAsecret123 rejected; EAAsecret123 again", ["EAAsecret123", null, "abc"])).toBe("token [redacted] rejected; [redacted] again");
    expect(redact("x".repeat(900), [])).toHaveLength(500);
  });

  it("builds safe error details from provider errors", () => {
    const at = new Date("2026-12-17T00:00:00Z");
    expect(errorInfo(Object.assign(new Error("bad tok-123456"), { kind: "auth", graphCode: 190 }), ["tok-123456"], at)).toEqual({ code: "meta.auth.190", message: "bad [redacted]", at: at.toISOString() });
    expect(errorInfo(Object.assign(new Error("nope"), { status: 401 }), [], at).code).toBe("http_401");
  });

  it("diffs required and granted permissions", () => {
    expect(permissionDiff(["a", "b", "c"], ["b", "x"])).toEqual({ required: ["a", "b", "c"], granted: ["b"], missing: ["a", "c"] });
  });

  it("derives the state from the newest test or error", () => {
    expect(testedState({}, false)).toBe("not_started");
    expect(testedState({}, true)).toBe("connected");
    expect(testedState({ last_test: { ok: true, at: "2026-12-17T01:00:00Z" } }, true)).toBe("verified");
    expect(testedState({ last_test: { ok: true, at: "2026-12-17T01:00:00Z" }, last_error: { code: "x", message: "", at: "2026-12-17T02:00:00Z" } }, true)).toBe("error");
  });
});
