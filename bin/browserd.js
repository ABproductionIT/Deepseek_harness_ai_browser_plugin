#!/usr/bin/env node
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { loadConfig, ensureDirs } from '../src/config.js';
import { BrowserSession } from '../src/session.js';
import { createApiServer } from '../src/api.js';

const { values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    'cdp-port': { type: 'string' },
    host: { type: 'string' },
    'data-dir': { type: 'string' },
    profile: { type: 'string' },
    chrome: { type: 'string' },
    headless: { type: 'boolean' },
    sandbox: { type: 'boolean' },
    'no-sandbox': { type: 'boolean' },
    token: { type: 'string' },
    warm: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  process.stdout.write(`browserd — Chrome-based browser with REST + MCP for agents

Usage: browserd [options]

  --port <n>          REST port (default 9333, env BROWSERD_PORT)
  --cdp-port <n>      Chrome DevTools port (default 9334)
  --host <addr>       Bind address (default 127.0.0.1)
  --data-dir <path>   Runtime state, logs and profile default location
  --profile <path>    Chrome user-data-dir (persistent cookies/history)
  --chrome <path>     Chrome executable (default /usr/bin/google-chrome)
  --headless          Run Chrome headless (less user-like)
  --sandbox           Force Chrome sandbox
  --no-sandbox        Disable Chrome sandbox (containers/restricted hosts)
  --token <token>     Require Authorization: Bearer <token>
  --warm              Open a blank Chrome tab at startup
  -h, --help          Show this help
`);
  process.exit(0);
}

const config = loadConfig({
  port: values.port ? Number(values.port) : undefined,
  cdpPort: values['cdp-port'] ? Number(values['cdp-port']) : undefined,
  host: values.host,
  dataDir: values['data-dir'],
  profileDir: values.profile,
  chromePath: values.chrome,
  headless: values.headless ? true : undefined,
  sandbox: values['no-sandbox'] ? 'off' : values.sandbox ? 'on' : undefined,
  token: values.token,
});
ensureDirs(config);

function log(...args) {
  process.stdout.write(`[${new Date().toISOString()}] ${args.join(' ')}\n`);
}

/** Refuse to double-start on the same port; report success if an instance answers. */
async function alreadyRunning() {
  try {
    const res = await fetch(`http://127.0.0.1:${config.port}/healthz`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

if (await alreadyRunning()) {
  log(`browserd already listening on http://${config.host}:${config.port}`);
  process.exit(0);
}

const session = new BrowserSession(config);
const server = createApiServer(session, config);

server.on('error', async (error) => {
  if (error?.code === 'EADDRINUSE') {
    if (await alreadyRunning()) {
      log(`another browserd owns port ${config.port}; exiting`);
      process.exit(0);
    }
    log(`port ${config.port} is in use by another process`);
    process.exit(1);
  }
  log(`server error: ${error?.stack ?? error}`);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  fs.writeFileSync(config.pidFile, `${process.pid}\n`);
  log(`browserd listening on http://${config.host}:${config.port} (CDP ${config.cdpPort})`);
  log(`REST: http://${config.host}:${config.port}/v1  MCP: http://${config.host}:${config.port}/mcp`);
  log(`Chrome profile: ${config.profileDir}`);
  if (values.warm) {
    session
      .open({})
      .then(() => log('Chrome is ready'))
      .catch((error) => log(`warm-up failed: ${error?.message ?? error}`));
  }
});

let stopping = false;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  log(`received ${signal}; closing HTTP server (Chrome stays alive for the next session)`);
  server.close();
  await server.batch?.shutdown().catch(() => {});
  await session.close();
  try {
    fs.rmSync(config.pidFile, { force: true });
  } catch {
    /* ignore */
  }
  process.exit(0);
}

process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('uncaughtException', (error) => log(`uncaughtException: ${error?.stack ?? error}`));
process.on('unhandledRejection', (error) => log(`unhandledRejection: ${error?.stack ?? error}`));
