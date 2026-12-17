import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MikxxClient } from "./client.ts";
import { outputSchemaFor, runTool, type ToolDef } from "./registry.ts";
import { ALL_TOOLS } from "./tools/index.ts";

export const SERVER_INFO = { name: "mikxx", version: "0.1.0" } as const;

export const INSTRUCTIONS = [
  "Mikxx automates WhatsApp, Facebook, Instagram, Meta Ads, CRM and support for ONE brand: the brand of the API key this connection uses.",
  "Every tool answers with structuredContent {status, data?, approval?, error?}.",
  "status=approval_required: nothing happened yet; a person must approve in the Mikxx dashboard. Tell the user and check later with mikxx_approvals_get. You cannot approve anything.",
  "status=policy_denied: a consent, opt-out, 24-hour window, template, frequency, budget or sandbox rule refused the action. Follow error.guidance; never retry to get around it.",
  "Never record consent the customer did not give. Bulk marketing only through campaigns; ad spend and publishing only through approval requests.",
].join("\n");

export function createMcpServer(client: MikxxClient, tools: ToolDef[] = ALL_TOOLS): McpServer {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  for (const def of tools) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.input,
        outputSchema: outputSchemaFor(def),
        annotations: { title: def.title, ...def.annotations },
        _meta: { "mikxx/scope": def.scope, "mikxx/approval_actions": def.approvalActions, "mikxx/area": def.area },
      },
      async (args: Record<string, unknown>) => runTool(client, def, args),
    );
  }
  return server;
}
