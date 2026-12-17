#!/usr/bin/env -S npx tsx
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MikxxClient } from "./client.ts";
import { createMcpServer } from "./server.ts";

/** Local stdio transport for Claude Desktop / Claude Code. Needs MIKXX_API_URL and MIKXX_API_KEY (a brand mkx_ key). */
async function main(): Promise<void> {
  const client = MikxxClient.fromEnv();
  const server = createMcpServer(client);
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; log to stderr only.
  process.stderr.write("mikxx-mcp: stdio server ready\n");
}

main().catch((e) => {
  process.stderr.write(`mikxx-mcp: ${(e as Error).message}\n`);
  process.exit(1);
});
