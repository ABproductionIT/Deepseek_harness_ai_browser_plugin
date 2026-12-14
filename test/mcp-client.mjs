import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['bin/mcp-stdio.js'],
  cwd: process.cwd(),
  env: { ...process.env, BROWSERD_PORT: '9333' },
  stderr: 'pipe',
});
transport.stderr?.on('data', (chunk) => process.stderr.write(`[child] ${chunk}`));

const client = new Client({ name: 'aibrowser-test', version: '0.0.1' });
await client.connect(transport);

const tools = await client.listTools();
console.log('tools:', tools.tools.length);
console.log(tools.tools.map((tool) => tool.name).join(', '));

const resources = await client.listResources().catch(() => ({ resources: [] }));
console.log('resources:', resources.resources.map((resource) => resource.uri).join(', '));

const tabs = await client.callTool({ name: 'browser_tabs', arguments: {} });
console.log('tabs result:', tabs.content?.[0]?.text?.slice(0, 200));

const snapshot = await client.callTool({
  name: 'browser_snapshot',
  arguments: { maxElements: 5, includeText: false },
});
console.log('snapshot:', snapshot.content?.[0]?.text?.slice(0, 400));

const source = await client.callTool({
  name: 'browser_source',
  arguments: { format: 'html', maxChars: 400 },
});
console.log('source:', source.content?.[0]?.text?.slice(0, 400));

await client.close();
process.exit(0);
