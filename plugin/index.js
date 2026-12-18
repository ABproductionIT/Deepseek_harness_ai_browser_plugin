import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'browser';
export const inject = ['tools'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
let PACKAGE_VERSION = '';
try {
  PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(DEFAULT_ROOT, 'package.json'), 'utf8')).version || '';
} catch {
  /* an external bundle may not expose its package.json */
}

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
    headless: raw.headless !== false,
    chromePath: raw.chromePath ? String(raw.chromePath) : undefined,
    profileDir: raw.profileDir ? String(raw.profileDir) : undefined,
    dataDir: raw.dataDir ? String(raw.dataDir) : undefined,
    root: raw.root ? String(raw.root) : DEFAULT_ROOT,
    token: raw.token ? String(raw.token) : '',
    timeoutMs: Number(raw.timeoutMs ?? 180_000),
    llm: {
      baseUrl: String(raw.llm?.baseUrl ?? raw.llmBaseUrl ?? ''),
      apiKey: String(raw.llm?.apiKey ?? raw.llmApiKey ?? ''),
      model: String(raw.llm?.model ?? raw.llmModel ?? ''),
      timeoutMs: Number(raw.llm?.timeoutMs ?? raw.llmTimeoutMs ?? 60_000),
      maxTokens: Number(raw.llm?.maxTokens ?? raw.llmMaxTokens ?? 4_096),
      maxInputChars: Number(raw.llm?.maxInputChars ?? raw.llmMaxInputChars ?? 24_000),
    },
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
      ...(config.llm.baseUrl ? { BROWSERD_LLM_BASE_URL: config.llm.baseUrl } : {}),
      ...(config.llm.apiKey ? { BROWSERD_LLM_API_KEY: config.llm.apiKey } : {}),
      ...(config.llm.model ? { BROWSERD_LLM_MODEL: config.llm.model } : {}),
      BROWSERD_LLM_TIMEOUT_MS: String(config.llm.timeoutMs),
      BROWSERD_LLM_MAX_TOKENS: String(config.llm.maxTokens),
      BROWSERD_LLM_MAX_INPUT_CHARS: String(config.llm.maxInputChars),
    },
  });
  child.unref();
  fs.closeSync(logFd);
}

function isBrowserdProcess(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 1) return false;
  try {
    const cmdline = fs.readFileSync(`/proc/${value}/cmdline`, 'utf8').replace(/\0/g, ' ');
    if (/browserd/i.test(cmdline)) return true;
  } catch {
    /* /proc is Linux-only */
  }
  try {
    const command = execFileSync('ps', ['-p', String(value), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 1500,
    });
    return /browserd/i.test(command);
  } catch {
    return false;
  }
}

async function ensureServer(config) {
  const state = servers.get(config.endpoint) ?? { checkedAt: 0, starting: null };
  servers.set(config.endpoint, state);
  if (Date.now() - state.checkedAt < 5_000) return;
  const current = await health(config);
  if (current) {
    if (!PACKAGE_VERSION || !current.version || current.version === PACKAGE_VERSION) {
      state.checkedAt = Date.now();
      return;
    }
    // A new plugin can need endpoints that an older browserd does not have
    // (/v1/panel/open). Restart only a service we can positively identify as
    // browserd; never kill an arbitrary PID reported from another namespace.
    if (!config.autoStart || !localEndpoint(config) || !isBrowserdProcess(current.pid)) {
      state.checkedAt = Date.now();
      return;
    }
    await fetch(`${config.endpoint}/v1/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
    try {
      process.kill(Number(current.pid), 'SIGTERM');
    } catch {
      /* the process may be gone */
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!(await health(config))) break;
    }
    const alive = await health(config);
    if (alive && isBrowserdProcess(alive.pid)) {
      try {
        process.kill(Number(alive.pid), 'SIGKILL');
      } catch {
        /* let the spawn surface the port conflict */
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (await health(config)) {
      // Could not stop the old instance; using it is safer than breaking tools.
      state.checkedAt = Date.now();
      return;
    }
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
async function call(config, method, pathname, payload, signal, sessionId) {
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
  if (sessionId && pathname !== '/v1/panel/close') {
    init.headers['x-aibrowser-session-id'] = String(sessionId);
  }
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
  const client = (method, pathname, payload, exec) =>
    call(config, method, pathname, payload, exec?.signal, exec?.agent?.sessionId);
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
      profile: { type: 'string', description: 'Chrome profile for the tab; defaults to the current profile.' },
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
    name: 'browser_vision',
    description:
      'Local object detection + scene recognition, no cloud. YOLOS-tiny detects COCO objects with boxes; Places365 classifies ' +
      'the scene/place. Works on the current screenshot, an element screenshot or an imagePath file. Models are bundled, load lazily ' +
      'and auto-unload after idle; action enable/disable/status manages them explicitly. includeOcr adds Tesseract text.',
    parameters: params({
      tabId: { type: 'string' },
      selector: { type: 'string' },
      fullPage: { type: 'boolean' },
      imagePath: { type: 'string' },
      threshold: { type: 'number', description: 'Object confidence; default 0.35.' },
      topk: { type: 'integer', description: 'Scene labels; default 8.' },
      includeOcr: { type: 'boolean', description: 'Include Tesseract text; default true.' },
      lang: { type: 'string' },
      action: { type: 'string', description: 'analyze (default), enable, disable, status. analyze auto-loads models; idle models unload automatically.' },
    }),
    execute: (args, exec) => client('POST', '/v1/vision', args, exec),
  });

  register({
    name: 'browser_scrape',
    description:
      'Full page scrape into one directory: raw HTML, DOM, text, readability Markdown, structured parse, frames, shadow roots, ' +
      'images, network bodies, cookies, headers and screenshot. Returns a manifest plus links; files saved under scrapes/.',
    parameters: params({
      tabId: { type: 'string' },
      url: { type: 'string', description: 'Navigate first; otherwise scrape the active tab.' },
      newTab: { type: 'boolean' },
      scrollToLoad: { type: 'boolean' },
      maxScrolls: { type: 'integer' },
      scrollDelayMs: { type: 'integer' },
      waitForSelector: { type: 'string' },
      waitMs: { type: 'integer' },
      includeHtml: { type: 'boolean' },
      includeDom: { type: 'boolean' },
      includeText: { type: 'boolean' },
      includeMarkdown: { type: 'boolean' },
      includeParse: { type: 'boolean' },
      includeImages: { type: 'boolean' },
      includeFrames: { type: 'boolean' },
      includeNetwork: { type: 'boolean' },
      includeNetworkBodies: { type: 'boolean' },
      includeCookies: { type: 'boolean' },
      includeScreenshot: { type: 'boolean' },
      fullPage: { type: 'boolean' },
      annotate: { type: 'boolean' },
      downloadImages: { type: 'boolean' },
      maxImages: { type: 'integer' },
      maxNetwork: { type: 'integer' },
      save: { type: 'boolean', description: 'Default true; false returns content inline.' },
      directory: { type: 'string' },
      inline: { type: 'boolean' },
    }),
    execute: (args, exec) => client('POST', '/v1/scrape', args, exec),
  });

  register({
    name: 'browser_crawl',
    description:
      'Breadth-first crawl from one or more URLs, scraping each page into its own directory. Same-domain and depth/page limits, ' +
      'include/exclude regex, optional link selector, delay. Writes crawl.json and index.jsonl.',
    parameters: params({
      url: { type: 'string' },
      urls: { type: 'array', items: { type: 'string' } },
      maxPages: { type: 'integer', description: 'Default 5.' },
      maxDepth: { type: 'integer', description: 'Default 1.' },
      sameDomain: { type: 'boolean' },
      delayMs: { type: 'integer', description: 'Default 800.' },
      includePattern: { type: 'string' },
      excludePattern: { type: 'string' },
      linkSelector: { type: 'string' },
      scrollToLoad: { type: 'boolean' },
      waitForSelector: { type: 'string' },
      waitMs: { type: 'integer' },
      save: { type: 'boolean' },
      directory: { type: 'string' },
    }),
    execute: (args, exec) => client('POST', '/v1/crawl', args, exec),
  });

  register({
    name: 'browser_extract',
    description:
      'Extract JSON from a page (or a URL) that matches a schema. Deterministic sources run first: CSS selectors ' +
      '(`x-extract` or a field map), page metadata, and JSON-LD. Remaining fields can be filled by the configured ' +
      'LLM fallback; without an LLM the result lists the missing fields so the agent can fill them. Returns data, ' +
      'per-field sources, missing fields, warnings, and optional saved path.',
    parameters: params({
      tabId: { type: 'string', description: 'Existing tab; defaults to the active tab.' },
      url: { type: 'string', description: 'Open this URL in a new tab first.' },
      schema: {
        type: 'object',
        additionalProperties: true,
        description:
          'JSON Schema (properties with optional x-extract/x-jsonld hints) or a field map such as ' +
          '{"title":"h1","price":{"selector":".price","type":"number"}}.',
      },
      llmFallback: { type: 'boolean', description: 'Fill missing fields with the configured LLM endpoint (default true).' },
      mode: { type: 'string', enum: ['dom', 'jsonld', 'hybrid'], description: 'Deterministic-only modes or hybrid (default).' },
      save: { type: 'boolean', description: 'Save the result JSON to pages/.' },
      maxTextChars: { type: 'integer', description: 'Text passed to the LLM (default 12000).' },
    }, ['schema']),
    execute: (args, exec) => client('POST', '/v1/extract', args, exec),
  });

  register({
    name: 'browser_batch',
    description:
      'Run and manage background browser jobs. action=create queues tasks (concurrency 1-6, default 3; per-domain ' +
      'rate limit; retries with backoff; checkpoints and resume). Supports schema extraction and a list→detail ' +
      'scenario (pagination, candidate filters, all matches). Artifacts, progress JSONL, results JSONL, and export ' +
      '(JSON/CSV) are saved under the service jobs directory. Actions: create, status, list, stop, resume, export, delete. ' +
      'Set profile on the job or on each task to isolate browser sessions; tasks can run in different profiles concurrently.',
    parameters: params({
      action: {
        type: 'string',
        enum: ['create', 'status', 'list', 'stop', 'resume', 'export', 'delete'],
        description: 'Default create when task fields are supplied.',
      },
      id: { type: 'string', description: 'Job id for status/stop/resume/export/delete.' },
      format: { type: 'string', enum: ['json', 'csv'], description: 'Export format (default json).' },
      tasks: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
        description: 'Task list, each {url, id?, meta?, schema?, llmFallback?, profile?}.',
      },
      urls: { type: 'array', items: { type: 'string' }, description: 'Shortcut for a URL task list.' },
      url: { type: 'string', description: 'Single task URL.' },
      name: { type: 'string' },
      profile: { type: 'string', description: 'Default Chrome profile for tasks that do not set one.' },
      concurrency: { type: 'integer', description: 'Parallel tabs, 1-6 (default 3).' },
      schema: { type: 'object', additionalProperties: true, description: 'Extraction schema applied to each task.' },
      llmFallback: { type: 'boolean', description: 'Allow LLM fallback for missing fields.' },
      rateLimit: {
        type: 'object',
        additionalProperties: true,
        description: 'Per-domain pacing, e.g. {defaultRps:2, perDomain:{"example.com":{"requestsPerSecond":0.5}}} or {defaultRps:1, defaultMinIntervalMs:1000}.',
      },
      maxAttempts: { type: 'integer', description: 'Attempts per task (default 3).' },
      backoff: {
        type: 'object',
        additionalProperties: true,
        description: 'Retry backoff: {baseMs, factor, maxMs, jitter}.',
      },
      scenario: {
        type: 'object',
        additionalProperties: true,
        description:
          'list-detail scenario: {type:"list-detail", list:{candidateSelector, textSelector?, filter:{textMatches,urlMatches,minTextLength?}, maxCandidates?, pagination:{nextSelector,maxPages}}, details:{schema?, llmFallback?, artifacts?}}.',
      },
      artifacts: {
        type: 'object',
        additionalProperties: true,
        description: 'Artifact switches: {enabled, html, dom, text, markdown, parse, network, networkBodies, screenshot, images, media, fullPage, frames, cookies, maxNetwork}.',
      },
      captcha: {
        type: 'object',
        additionalProperties: true,
        description: 'Captcha handling: {enabled, action:"solve"|"report", solveTimeoutMs, waitMs}.',
      },
      webhook: {
        type: 'object',
        additionalProperties: true,
        description: 'Webhook {url, events?, headers?}. Events: job.completed, job.failed, task.completed, task.failed.',
      },
      waitUntil: { type: 'string', enum: ['domcontentloaded', 'load', 'networkidle', 'commit'] },
      waitForSelector: { type: 'string' },
      waitMs: { type: 'integer' },
      tasksOnly: { type: 'boolean', description: 'status: include task records (default false).' },
    }),
    async execute(args, exec) {
      const action = args.action ?? 'create';
      if (action === 'list') return client('GET', '/v1/jobs', undefined, exec);
      if (action === 'create') {
        const payload = { ...args };
        delete payload.action;
        delete payload.id;
        delete payload.format;
        delete payload.tasksOnly;
        return client('POST', '/v1/jobs', payload, exec);
      }
      if (!args.id) throw new Error(`browser_batch ${action} requires id`);
      const id = encodeURIComponent(args.id);
      if (action === 'status') {
        return client('GET', `/v1/jobs/${id}`, { tasks: args.tasksOnly === true ? 1 : 0 }, exec);
      }
      if (action === 'stop') return client('POST', `/v1/jobs/${id}/stop`, {}, exec);
      if (action === 'resume') {
        return client('POST', `/v1/jobs/${id}/resume`, args.concurrency ? { concurrency: args.concurrency } : {}, exec);
      }
      if (action === 'export') return client('GET', `/v1/jobs/${id}/export`, { format: args.format ?? 'json' }, exec);
      if (action === 'delete') return client('DELETE', `/v1/jobs/${id}`, {}, exec);
      throw new Error(`unsupported browser_batch action: ${action}`);
    },
  });

  register({
    name: 'browser_attach',
    description:
      'Attach to any already-running Chrome/Chromium DevTools endpoint (real profile, logins, OSINT identities). ' +
      'No account provider required. detach leaves the foreign browser open; status reports the current mode.',
    parameters: params({
      action: { type: 'string', enum: ['attach', 'detach', 'status'], description: 'Default attach.' },
      cdpUrl: { type: 'string', description: 'e.g. http://127.0.0.1:9222' },
      host: { type: 'string', description: 'Default 127.0.0.1.' },
      port: { type: 'integer', description: 'CDP port; alternative to cdpUrl.' },
    }),
    execute: (args, exec) => client('POST', '/v1/attach', args, exec),
  });

  register({
    name: 'browser_profiles',
    description:
      'Generic Chrome user-data-dir management: list, current, create, use, import, remove. ' +
      'Profiles hold cookies/localStorage/logins but are not tied to any account or provider. ' +
      'Multiple profiles can run at the same time; tabs and batch tasks can select a profile.',
    parameters: params({
      action: { type: 'string', enum: ['list', 'current', 'create', 'use', 'import', 'remove'], description: 'Default list.' },
      name: { type: 'string' },
      sourceDir: { type: 'string', description: 'Chrome user-data-dir or single profile dir, for import.' },
      force: { type: 'boolean', description: 'Replace an existing profile on import.' },
    }),
    execute: (args, exec) => client('POST', '/v1/profiles', args, exec),
  });

  register({
    name: 'browser_sessions',
    description: 'Save, list, restore or delete sets of open tabs. Cookies/logins live in the profile; saved tabs include their profiles.',
    parameters: params({
      action: { type: 'string', enum: ['save', 'list', 'restore', 'delete'], description: 'Default list.' },
      name: { type: 'string' },
      replace: { type: 'boolean', description: 'restore: close tabs that existed before the restore.' },
    }),
    execute: (args, exec) => client('POST', '/v1/sessions', args, exec),
  });

  register({
    name: 'browser_ocr',
    description:
      'OCR the current page/element screenshot or an imagePath file. Bundled Tesseract data: eng, rus, hye; ' +
      'other languages fall back to tesseract.js download. Returns text, confidence, line boxes and screenshot path.',
    parameters: params({
      tabId: { type: 'string' },
      selector: { type: 'string', description: 'OCR a screenshot of this element.' },
      fullPage: { type: 'boolean' },
      imagePath: { type: 'string', description: 'OCR an existing local image.' },
      lang: { type: 'string', description: 'Default eng+rus+hye.' },
      psm: { type: 'integer', description: 'Tesseract PSM 0-13.' },
    }),
    execute: (args, exec) => client('POST', '/v1/ocr', args, exec),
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
      annotate: { type: 'boolean', description: 'Draw numbered boxes over interactive elements.' },
      maxMarks: { type: 'integer', description: 'Default 60, max 300.' },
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
      const lines = [
        `Screenshot saved: ${result.path}`,
        `URL: ${result.url}`,
        `Bytes: ${result.bytes}`,
        `Format: ${result.format} (${result.mimeType})`,
      ];
      if (result.annotated) {
        lines.push(`Annotations: ${result.annotationCount} (use annotations JSON below, or click refs)`);
        lines.push(JSON.stringify(result.annotations ?? [], null, 2));
      }
      return { text: lines.join('\n'), path: result.path, ...result };
    },
  });

  register({
    name: 'browser_tabs',
    description:
      'List all open tabs with ids, URLs, titles, profiles and the active one. ' +
      'Also return recent tab closures and manual closures by the user.',
    parameters: params({}),
    execute: async (_args, exec) => {
      const [tabs, chrome, closed, manualClosed] = await Promise.all([
        client('GET', '/v1/tabs', {}, exec),
        client('GET', '/v1/health', {}, exec),
        client('GET', '/v1/closed', { limit: 10 }, exec),
        client('GET', '/v1/closed', { limit: 10, by: 'user' }, exec),
      ]);
      return { tabs, chrome, closed, manualClosed };
    },
  });

  register({
    name: 'browser_close',
    description:
      'Close one Chrome tab (defaults to the active tab) and record it as an agent action. ' +
      'Does NOT close the AI Browser panel; use browser_shutdown when the user asks to close the browser.',
    parameters: params({ tabId: { type: 'string' } }),
    execute: (args, exec) => client('POST', '/v1/close', args, exec),
  });

  register({
    name: 'browser_shutdown',
    description:
      'Close the whole AI Browser: closes the AI Browser tab in the DSH right Sidebar and shuts down all Chrome profiles. ' +
      'Use this when the user says to close the browser (for example "закрой браузер"), not browser_close.',
    parameters: params({}),
    execute: (args, exec) => client('POST', '/v1/panel/close', args, exec),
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
      includeBodies: { type: 'boolean', description: 'Include captured response bodies (default true).' },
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
    name: 'browser_log',
    description:
      'Write a log line into the AI Browser panel for a tab. Use it to record what the agent found, did not find, ' +
      'or did. The line appears in the panel log tail with the tab number. Levels: info, success (found), warning ' +
      '(not found), error, action.',
    parameters: params(
      {
        tabId: { type: 'string', description: 'Tab for this log line; defaults to the active tab.' },
        message: { type: 'string', description: 'Text to show in the log.' },
        level: {
          type: 'string',
          enum: ['info', 'success', 'warning', 'error', 'action'],
          description: 'Log level (default info).',
        },
        data: { type: 'object', additionalProperties: true, description: 'Optional structured details.' },
      },
      ['message'],
    ),
    execute: (args, exec) => client('POST', '/v1/log', args, exec),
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

  // Start only the local browserd service at profile boot. Chrome starts when
  // the AI Browser panel or a browser tool actually needs a page.
  if (config.autoStart) ensureServer(config).catch(() => {});

  return {
    endpoint: config.endpoint,
    tools: [...tools.keys()],
  };
}
