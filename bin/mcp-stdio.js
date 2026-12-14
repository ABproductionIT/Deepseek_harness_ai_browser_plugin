#!/usr/bin/env node
/**
 * MCP server over stdio. It never touches stdout itself: the stdio transport
 * owns that stream. Chrome and the REST service are started lazily on the first
 * tool call, so MCP discovery/probing stays fast.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from '../src/mcp.js';
import { BrowserdClient } from '../src/client.js';
import { loadConfig } from '../src/config.js';

const config = loadConfig();
const client = new BrowserdClient({ config });
const server = createMcpServer(client, config);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[aibrowser-mcp] ready (browserd ${config.port}, profile ${config.profileDir})`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await server.close().catch(() => {});
    process.exit(0);
  });
}
