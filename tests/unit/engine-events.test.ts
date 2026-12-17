import { describe, expect, it } from "vitest";
import { EVENT_PAYLOAD_KEYS } from "../../apps/api/src/engine/events.ts";
import { EVENT_NAMES, MX_DEFS, workflowsForEvent } from "../../workflows/engine/index.ts";

describe("engine events", () => {
  it("the API knows exactly the engine's event names", () => {
    expect(Object.keys(EVENT_PAYLOAD_KEYS).sort()).toEqual([...EVENT_NAMES].sort());
  });

  it("every emitted event carries the required inputs of each subscribing workflow", () => {
    const gaps: string[] = [];
    for (const [name, keys] of Object.entries(EVENT_PAYLOAD_KEYS)) {
      if (!keys) continue;
      for (const id of workflowsForEvent(name)) {
        const def = MX_DEFS.find((d) => d.id === id)!;
        const required = Object.entries(def.inputs ?? {}).filter(([, t]) => t.endsWith("!")).map(([k]) => k);
        for (const k of required) if (!keys.includes(k)) gaps.push(`${id} needs ${k} from ${name}`);
      }
    }
    expect(gaps).toEqual([]);
  });
});
