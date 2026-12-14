import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'browser';
export const inject = ['tools'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');

/**
 * Normalize the profile entry's config. Every field is optional; the service is
 * expected on localhost with the default port.
 * @param {Record<string, any>} [raw]
 */
function normalizeConfig(raw = {}) {
  const endpoint = String(raw.endpoint ?? 'http://127.0.0.1:9333').replace(/\/+$/, '');
  return {
    endpoint,
    autoStart: raw.autoStart !== false,
    headless: raw.headless === true,
    chromePath: raw.chromePath ? String(raw.chromePath) : undefined,
    profileDir: raw.profileDir ? String(raw.profileDir) : undefined,
    dataDir: raw.dataDir ? String(raw.dataDir) : undefined,
    root: raw.root ? String(raw.root) : DEFAULT_ROOT,
    token: raw.token ? String(raw.token) : '',
    timeoutMs: Number(raw.timeoutMs ?? 180_000),
  };
}

/** Per-endpoint auto-start state, shared across plugin reloads in one process. */
const servers = new Map();

async function health(config) {
  try {
    const res = await fetch(`${config.endpoint}/healthz`, { signal: AbortSignal.timeout(1200) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function localEndpoint(config) {
  try {
    const url = new URL(config.endpoint);
    return ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function spawnBrowserd(config) {
  const url = new URL(config.endpoint);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const dataDir = path.resolve(config.dataDir ?? path.join(config.root, '.browserd'));
  fs.mkdirSync(dataDir, { recursive: true });
  const logFd = fs.openSync(path.join(dataDir, 'browserd.log'), 'a');
  const args = [
    path.join(config.root, 'bin', 'browserd.js'),
    '--port',
    port,
    '--cdp-port',
    String(Number(port) + 1),
    '--data-dir',
    dataDir,
  ];
  if (config.profileDir) args.push('--profile', config.profileDir);
  if (config.chromePath) args.push('--chrome', config.chromePath);
  if (config.headless) args.push('--headless');
  if (config.token) args.push('--token', config.token);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      BROWSERD_DATA_DIR: dataDir,
      ...(config.profileDir ? { BROWSERD_PROFILE_DIR: config.profileDir } : {}),
      ...(config.chromePath ? { CHROME_PATH: config.chromePath } : {}),
      ...(config.token ? { BROWSERD_TOKEN: config.token } : {}),
    },
  });
  child.unref();
  fs.closeSync(logFd);
}

async function ensureServer(config) {
  const state = servers.get(config.endpoint) ?? { checkedAt: 0, starting: null };
  servers.set(config.endpoint, state);
  if (Date.now() - state.checkedAt < 5_000) return;
  if (await health(config)) {
    state.checkedAt = Date.now();
    return;
  }
  if (!config.autoStart || !localEndpoint(config)) {
    throw new Error(`browserd is not reachable at ${config.endpoint} (autoStart=${config.autoStart})`);
  }
  if (!state.starting) {
    state.starting = (async () => {
      spawnBrowserd(config);
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (await health(config)) return;
      }
      throw new Error(`browserd did not start at ${config.endpoint}; see ${path.join(config.root, '.browserd', 'browserd.log')}`);
    })().finally(() => {
      state.starting = null;
    });
  }
  await state.starting;
  state.checkedAt = Date.now();
}

/**
 * @param {Record<string, any>} config
 * @param {'GET'|'POST'} method
 * @param {string} pathname
 * @param {Record<string, any>} [payload]
 * @param {AbortSignal} [signal]
 */
async function call(config, method, pathname, payload, signal) {
  await ensureServer(config);
  const url = new URL(config.endpoint + pathname);
  const init = {
    method,
    headers: { accept: 'application/json' },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
      : AbortSignal.timeout(config.timeoutMs),
  };
  if (config.token) init.headers.authorization = `Bearer ${config.token}`;
  if (method === 'GET') {
    for (const [key, value] of Object.entries(payload ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  } else {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(payload ?? {});
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { text };
  }
  if (!res.ok) {
    const message = data?.error || data?.message || `${method} ${pathname} failed with HTTP ${res.status}`;
    throw new Error(message);
  }
  return data;
}

const textBlock = (value) => [{ type: 'text', text: value }];

const jsonRender = (_args, value) => textBlock(JSON.stringify(value, null, 2));

/** Open parameters mirror the REST DTOs; no JSON-schema extensions are needed. */
const params = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const outputObject = {
  schema: { type: 'object', additionalProperties: true },
  render: jsonRender,
};

/**
 * Plugin entry. Registers browser tools on ctx.tools; the browser service and
 * Chrome start lazily on the first call, so harness startup stays fast.
 * @param {any} ctx
 * @param {Record<string, any>} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const client = (method, pathname, payload, exec) => call(config, method, pathname, payload, exec?.signal);
  /** @type {Map<string, any>} */
  const tools = new Map();

  const register = (definition) => {
    tools.set(definition.name, definition);
    ctx.tools.register({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
      output: definition.output ?? outputObject,
      async execute(args, exec) {
        return definition.execute(args ?? {}, exec);
      },
    });
  };

  register({
    name: 'browser_open',
    description:
      'Start the real Chrome browser (persistent profile, visible window) and open a tab. Call this before other browser tools. ' +
      'The first call may take a few seconds; the browser then stays warm for later calls.',
    parameters: params({
      url: { type: 'string', description: 'Optional page to open.' },
      newTab: { type: 'boolean', description: 'Always create a new tab.' },
    }),
    execute: (args, exec) => client('POST', '/v1/open', args, exec),
  });

  register({
    name: 'browser_navigate',
    description: 'Navigate a tab to a URL and wait for the document to load. Returns final URL, title and HTTP status.',
    parameters: params(
      {
        url: { type: 'string', description: 'Absolute URL or bare hostname; https is assumed.' },
        tabId: { type: 'string', description: 'Target tab; defaults to the active tab.' },
        waitUntil: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'networkidle', 'commit'],
          description: 'Load state (default domcontentloaded).',
        },
      },
      ['url'],
    ),
    execute: (args, exec) => client('POST', '/v1/navigate', args, exec),
  });

  register({
    name: 'browser_search',
    description:
      'Search Google (default), Bing or DuckDuckGo through the visible browser UI. The query is typed with human keystroke timing. ' +
      'Returns structured organic results and saves the complete result-page HTML. Captcha challenges are reported, never bypassed.',
    parameters: params({
      query: { type: 'string', description: 'Search query.' },
      engine: { type: 'string', enum: ['google', 'bing', 'duckduckgo'], description: 'Default google.' },
      maxResults: { type: 'integer', description: '1-30, default 10.' },
      tabId: { type: 'string' },
      screenshot: { type: 'boolean', description: 'Save a screenshot of the results page.' },
      captchaMode: { type: 'string', enum: ['auto', 'off'], description: 'auto tries the checkbox; off only reports.' },
    }, ['query']),
    execute: (args, exec) => client('POST', '/v1/search', args, exec),
  });

  register({
    name: 'browser_captcha',
    description:
      'Detect and handle an in-browser captcha. status reports the widget; solve clicks the "I am not a robot" checkbox ' +
      'with a human pointer (reCAPTCHA, hCaptcha, Turnstile, Google /sorry); wait polls until it disappears. ' +
      'Image/slider challenges must be finished by a human in the visible Chrome window.',
    parameters: params({
      action: { type: 'string', enum: ['status', 'solve', 'wait'], description: 'Default status.' },
      tabId: { type: 'string' },
      timeoutMs: { type: 'integer', description: 'solve default 8000; wait default 60000.' },
      screenshot: { type: 'boolean', description: 'Save a screenshot when a captcha is present.' },
    }),
    execute: (args, exec) => client('POST', '/v1/captcha', args, exec),
  });

  register({
    name: 'browser_snapshot',
    description:
      'List visible interactive elements with stable refs (links, buttons, inputs) plus a text preview of the page. ' +
      'Pass the refs to browser_click and browser_type.',
    parameters: params({
      tabId: { type: 'string' },
      maxElements: { type: 'integer', description: 'Default 120, max 400.' },
      includeText: { type: 'boolean', description: 'Include visible page text (default true).' },
    }),
    execute: (args, exec) => client('GET', '/v1/snapshot', args, exec),
  });

  register({
    name: 'browser_source',
    description:
      'Get the full source of the loaded page: html is the original document response, dom is the current DOM, text is visible text. ' +
      'The complete source is saved to disk; output is truncated to maxChars with the file path included.',
    parameters: params({
      tabId: { type: 'string' },
      format: { type: 'string', enum: ['html', 'dom', 'text'], description: 'Default html.' },
      selector: { type: 'string', description: 'Return outerHTML of this CSS selector instead.' },
      maxChars: { type: 'integer', description: 'Inline limit, default 60000, max 400000.' },
      save: { type: 'boolean', description: 'Save the full source to disk (default true).' },
    }),
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          path: { type: 'string' },
          chars: { type: 'integer' },
          url: { type: 'string' },
        },
        additionalProperties: true,
        required: ['text'],
      },
      render: (_args, value) => textBlock(String(value.text ?? '')),
    },
    async execute(args, exec) {
      const maxChars = Math.min(Math.max(Number(args.maxChars ?? 60_000), 0), 400_000);
      const result = await client('GET', '/v1/source', { ...args, save: args.save !== false }, exec);
      const limit = maxChars > 0 ? maxChars : String(result.content).length;
      const header = [
        `URL: ${result.url}`,
        `TITLE: ${result.title}`,
        `FORMAT: ${result.format}  HTTP: ${result.httpStatus ?? '?'}  CHARS: ${result.chars}`,
        `SAVED: ${result.path ?? '(not saved)'}`,
        maxChars > 0 && result.chars > limit
          ? `NOTE: inline output truncated to ${limit} chars; read the SAVED file for the complete source.`
          : null,
        '---',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        text: `${header}\n${String(result.content).slice(0, limit)}`,
        path: result.path ?? '',
        chars: result.chars,
        url: result.url,
      };
    },
  });

  register({
    name: 'browser_parse',
    description:
      'Structured parse of the loaded page: meta/OpenGraph/Twitter, canonical, favicon, headings, links, tables, forms, ' +
      'JSON-LD and visible main text. The full JSON is saved to pages/.',
    parameters: params({
      tabId: { type: 'string' },
      includeMeta: { type: 'boolean' },
      includeText: { type: 'boolean' },
      includeLinks: { type: 'boolean' },
      includeImages: { type: 'boolean' },
      includeTables: { type: 'boolean' },
      includeForms: { type: 'boolean' },
      includeJsonLd: { type: 'boolean' },
      maxLinks: { type: 'integer', description: 'Default 200.' },
      maxImages: { type: 'integer', description: 'Default 50.' },
      maxTables: { type: 'integer', description: 'Default 10.' },
      maxTextChars: { type: 'integer', description: 'Default 12000.' },
      save: { type: 'boolean', description: 'Save JSON to pages/ (default true).' },
    }),
    execute: (args, exec) => client('POST', '/v1/parse', args, exec),
  });

  register({
    name: 'browser_images',
    description:
      'List images on the page (img + CSS backgrounds) with URLs, alt text and sizes. Set download=true to save images ' +
      'to images/ using the page cookies/Referer; returns local paths, dimensions and MIME types.',
    parameters: params({
      tabId: { type: 'string' },
      maxImages: { type: 'integer', description: 'Default 50.' },
      download: { type: 'boolean' },
      maxDownloads: { type: 'integer', description: 'Default 10.' },
      minWidth: { type: 'integer' },
      minHeight: { type: 'integer' },
      includeBackground: { type: 'boolean', description: 'Include CSS background-image URLs (default true).' },
    }),
    execute: (args, exec) => client('POST', '/v1/images', args, exec),
  });

  register({
    name: 'browser_download_image',
    description:
      'Download one image by index from browser_images, by direct URL, or by CSS selector (img or element with background-image). ' +
      'Saves to images/ and returns path and dimensions.',
    parameters: params({
      tabId: { type: 'string' },
      index: { type: 'integer' },
      url: { type: 'string' },
      selector: { type: 'string' },
      name: { type: 'string', description: 'Optional filename base.' },
    }),
    execute: (args, exec) => client('POST', '/v1/download-image', args, exec),
  });

  register({
    name: 'browser_click',
    description:
      'Click by snapshot ref, CSS selector, visible text, or viewport coordinates. The pointer follows a human-like path and the call waits for navigation.',
    parameters: params({
      tabId: { type: 'string' },
      ref: { type: 'string', description: 'Ref from browser_snapshot, e.g. e12.' },
      selector: { type: 'string', description: 'CSS selector.' },
      text: { type: 'string', description: 'Visible text of the first matching element.' },
      x: { type: 'number' },
      y: { type: 'number' },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      clickCount: { type: 'integer', description: '1-3.' },
    }),
    execute: (args, exec) => client('POST', '/v1/click', args, exec),
  });

  register({
    name: 'browser_type',
    description:
      'Focus a field (ref, selector, or the focused element) and type text with human keystroke timing. Set submit=true to press Enter.',
    parameters: params({
      tabId: { type: 'string' },
      ref: { type: 'string' },
      selector: { type: 'string' },
      text: { type: 'string', description: 'Text to type.' },
      submit: { type: 'boolean' },
      clear: { type: 'boolean', description: 'Clear the field first (default true).' },
      delayMs: { type: 'integer', description: 'Base per-character delay, default ~85ms.' },
    }, ['text']),
    execute: (args, exec) => client('POST', '/v1/type', args, exec),
  });

  register({
    name: 'browser_press',
    description: 'Press a key such as Enter, Tab, Escape, PageDown, or Control+L.',
    parameters: params(
      {
        key: { type: 'string', description: 'Playwright key name.' },
        tabId: { type: 'string' },
      },
      ['key'],
    ),
    execute: (args, exec) => client('POST', '/v1/press', args, exec),
  });

  register({
    name: 'browser_scroll',
    description: 'Scroll with the mouse wheel and return the resulting scroll position.',
    parameters: params({
      tabId: { type: 'string' },
      dy: { type: 'number', description: 'Vertical pixels; positive is down. Default 600.' },
      dx: { type: 'number' },
      smooth: { type: 'boolean', description: 'Split the movement into several wheel ticks.' },
    }),
    execute: (args, exec) => client('POST', '/v1/scroll', args, exec),
  });

  register({
    name: 'browser_screenshot',
    description:
      'Save a PNG/JPEG screenshot and return its path (open it with read_image). Optionally capture the full page or one element.',
    parameters: params({
      tabId: { type: 'string' },
      fullPage: { type: 'boolean' },
      selector: { type: 'string' },
      inline: { type: 'boolean', description: 'Also return the image inline.' },
      format: { type: 'string', enum: ['png', 'jpeg'], description: 'Default png.' },
      quality: { type: 'integer', description: 'JPEG quality 1-100.' },
    }),
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          path: { type: 'string' },
        },
        additionalProperties: true,
        required: ['text'],
      },
      render: (_args, value) => textBlock(String(value.text ?? '')),
    },
    async execute(args, exec) {
      const result = await client('POST', '/v1/screenshot', args, exec);
      const text = `Screenshot saved: ${result.path}\nURL: ${result.url}\nBytes: ${result.bytes}`;
      return { text, path: result.path, ...result };
    },
  });

  register({
    name: 'browser_tabs',
    description: 'List all open tabs with ids, URLs, titles and the active one.',
    parameters: params({}),
    execute: async (_args, exec) => ({
      tabs: await client('GET', '/v1/tabs', {}, exec),
      chrome: await client('GET', '/v1/health', {}, exec),
    }),
  });

  register({
    name: 'browser_close',
    description: 'Close one tab (defaults to the active tab). Chrome keeps running for the next call.',
    parameters: params({ tabId: { type: 'string' } }),
    execute: (args, exec) => client('POST', '/v1/close', args, exec),
  });

  register({
    name: 'browser_eval',
    description:
      'Evaluate a JavaScript expression in the page and return the JSON result. Statement bodies with return are wrapped in an async IIFE.',
    parameters: params(
      {
        script: { type: 'string' },
        tabId: { type: 'string' },
      },
      ['script'],
    ),
    execute: (args, exec) => client('POST', '/v1/eval', args, exec),
  });

  register({
    name: 'browser_network',
    description: 'Recent requests/responses for a tab, including status, MIME type and failures.',
    parameters: params({
      tabId: { type: 'string' },
      limit: { type: 'integer', description: 'Default 100, max 500.' },
      filter: { type: 'string', description: 'Only URLs containing this substring.' },
      includeStatic: { type: 'boolean', description: 'Include images/fonts/css (default true).' },
    }),
    execute: (args, exec) => client('GET', '/v1/network', args, exec),
  });

  register({
    name: 'browser_console',
    description: 'Console messages and page errors captured for a tab.',
    parameters: params({
      tabId: { type: 'string' },
      limit: { type: 'integer', description: 'Default 100, max 200.' },
    }),
    execute: (args, exec) => client('GET', '/v1/console', args, exec),
  });

  register({
    name: 'browser_wait',
    description: 'Wait for a selector, text, URL fragment, network idle, or a fixed delay.',
    parameters: params({
      tabId: { type: 'string' },
      selector: { type: 'string' },
      text: { type: 'string' },
      urlContains: { type: 'string' },
      networkIdle: { type: 'boolean' },
      timeoutMs: { type: 'integer', description: 'Default 15000; fixed delay when no condition is given.' },
    }),
    execute: (args, exec) => client('POST', '/v1/wait', args, exec),
  });

  return {
    endpoint: config.endpoint,
    tools: [...tools.keys()],
  };
}
