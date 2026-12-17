import type { ToolDef } from "../registry.ts";
import { coreTools } from "./core.ts";
import { growthTools } from "./growth.ts";
import { messagingTools } from "./messaging.ts";
import { workflowTools } from "./workflows.ts";

/**
 * Every tool the Mikxx MCP server exposes. There is deliberately no tool to approve or
 * reject requests, manage credentials, toggle live mode or issue API keys: those are
 * human-only actions in the dashboard.
 */
export const ALL_TOOLS: ToolDef[] = [...coreTools, ...messagingTools, ...growthTools, ...workflowTools] as unknown as ToolDef[];
