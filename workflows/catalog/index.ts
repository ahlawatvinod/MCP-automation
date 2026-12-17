import type { WorkflowSpec } from "@mikxx/core";
import { CORE } from "./core.ts";
import { type Def, toSpec } from "./dsl.ts";
import { ENGAGEMENT } from "./engagement.ts";
import { GROWTH } from "./growth.ts";
import { OPERATIONS } from "./operations.ts";
import { SUBWORKFLOWS } from "./subworkflows.ts";

export const PHASES: Record<number, string> = {
  1: "Infrastructure",
  2: "Brand onboarding",
  3: "Meta Business integration",
  4: "WhatsApp setup",
  5: "Webhook management",
  6: "Claude MCP connection",
  7: "AI knowledge base",
  8: "Customer support automation",
  9: "Marketing campaigns",
  10: "Lead generation",
  11: "Social media management",
  12: "Advertising automation",
  13: "CRM",
  14: "Superadmin dashboard and operations",
  15: "Security and compliance",
  16: "Testing and monitoring",
  17: "Production deployment and launch",
};

export const SUB_DEFS: Def[] = SUBWORKFLOWS;
export const MX_DEFS: Def[] = [...CORE, ...ENGAGEMENT, ...GROWTH, ...OPERATIONS];
export const ALL_DEFS: Def[] = [...SUB_DEFS, ...MX_DEFS];

export function allSpecs(): WorkflowSpec[] {
  return ALL_DEFS.map(toSpec);
}

export { MCP_TOOLS } from "./tools.ts";
export { API } from "./api.ts";

const BY_ID = new Map(ALL_DEFS.map((d) => [d.id, d]));

/** The catalog definition with this id (MX- or SW-), or undefined. */
export function getDef(id: string): Def | undefined {
  return BY_ID.get(id);
}
