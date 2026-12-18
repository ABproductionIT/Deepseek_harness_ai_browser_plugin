import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

function boolEnv(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(v.toLowerCase());
}

function intEnv(name, fallback) {
  const v = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) ? v : fallback;
}

/** Locate a usable Chrome/Chromium on the supported desktop platforms. */
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore unreadable candidates */
    }
  }
  return process.env.CHROME_PATH || '/usr/bin/google-chrome';
}

/**
 * Resolve all runtime paths and options. Overrides win over environment,
 * environment wins over defaults.
 * @param {Record<string, unknown>} [overrides]
 */
export function loadConfig(overrides = {}) {
  const dataDir = path.resolve(
    /** @type {string} */ (overrides.dataDir ?? process.env.BROWSERD_DATA_DIR ?? path.join(ROOT, '.browserd')),
  );
  const config = {
    root: ROOT,
    dataDir,
    profileDir: path.resolve(
      /** @type {string} */ (overrides.profileDir ?? process.env.BROWSERD_PROFILE_DIR ?? path.join(dataDir, 'chrome-profile')),
    ),
    pagesDir: path.resolve(
      /** @type {string} */ (overrides.pagesDir ?? process.env.BROWSERD_PAGES_DIR ?? path.join(ROOT, 'pages')),
    ),
    screenshotsDir: path.resolve(
      /** @type {string} */ (overrides.screenshotsDir ?? process.env.BROWSERD_SCREENSHOTS_DIR ?? path.join(ROOT, 'screenshots')),
    ),
    downloadsDir: path.resolve(
      /** @type {string} */ (overrides.downloadsDir ?? process.env.BROWSERD_DOWNLOADS_DIR ?? path.join(ROOT, 'downloads')),
    ),
    imagesDir: path.resolve(
      /** @type {string} */ (overrides.imagesDir ?? process.env.BROWSERD_IMAGES_DIR ?? path.join(ROOT, 'images')),
    ),
    host: String(overrides.host ?? process.env.BROWSERD_HOST ?? '127.0.0.1'),
    port: Number(overrides.port ?? intEnv('BROWSERD_PORT', 9333)),
    cdpHost: String(overrides.cdpHost ?? process.env.BROWSERD_CDP_HOST ?? '127.0.0.1'),
    cdpPort: Number(overrides.cdpPort ?? intEnv('BROWSERD_CDP_PORT', 9334)),
    chromePath: String(overrides.chromePath ?? process.env.CHROME_PATH ?? findChrome()),
    headless: Boolean(overrides.headless ?? boolEnv('BROWSERD_HEADLESS', false)),
    /** @type {'auto'|'on'|'off'} */
    sandbox: /** @type {any} */ (overrides.sandbox ?? process.env.BROWSERD_SANDBOX ?? 'auto'),
    lang: String(overrides.lang ?? process.env.BROWSERD_LANG ?? 'en-US'),
    windowSize: String(overrides.windowSize ?? process.env.BROWSERD_WINDOW_SIZE ?? '1440,900'),
    token: String(overrides.token ?? process.env.BROWSERD_TOKEN ?? ''),
    maxImageBytes: Number(
      overrides.maxImageBytes ?? intEnv('BROWSERD_MAX_IMAGE_BYTES', 30 * 1024 * 1024),
    ),
    ocrLang: String(overrides.ocrLang ?? process.env.BROWSERD_OCR_LANG ?? 'eng+rus+hye'),
    modelsDir: path.resolve(
      /** @type {string} */ (overrides.modelsDir ?? process.env.BROWSERD_MODELS_DIR ?? path.join(ROOT, 'models')),
    ),
    visionIdleMs: Math.max(
      1000,
      Number(overrides.visionIdleMs ?? process.env.BROWSERD_VISION_IDLE_MS ?? 60_000) || 60_000,
    ),
    captureNetworkBodies: Boolean(
      overrides.captureNetworkBodies ?? boolEnv('BROWSERD_CAPTURE_NETWORK_BODIES', true),
    ),
    maxNetworkBodyBytes: Number(
      overrides.maxNetworkBodyBytes ?? intEnv('BROWSERD_MAX_NETWORK_BODY_BYTES', 200_000),
    ),
    maxNetworkBodyChars: Number(
      overrides.maxNetworkBodyChars ?? intEnv('BROWSERD_MAX_NETWORK_BODY_CHARS', 100_000),
    ),
    maxNetworkBodyEntries: Number(
      overrides.maxNetworkBodyEntries ?? intEnv('BROWSERD_MAX_NETWORK_BODY_ENTRIES', 200),
    ),
    jobsDir: path.resolve(
      /** @type {string} */ (overrides.jobsDir ?? process.env.BROWSERD_JOBS_DIR ?? path.join(dataDir, 'jobs')),
    ),
    llm: {
      baseUrl: String(overrides.llmBaseUrl ?? process.env.BROWSERD_LLM_BASE_URL ?? ''),
      apiKey: String(overrides.llmApiKey ?? process.env.BROWSERD_LLM_API_KEY ?? ''),
      model: String(overrides.llmModel ?? process.env.BROWSERD_LLM_MODEL ?? ''),
      timeoutMs: Number(overrides.llmTimeoutMs ?? intEnv('BROWSERD_LLM_TIMEOUT_MS', 60_000)),
      maxTokens: Number(overrides.llmMaxTokens ?? intEnv('BROWSERD_LLM_MAX_TOKENS', 4096)),
      maxInputChars: Number(overrides.llmMaxInputChars ?? intEnv('BROWSERD_LLM_MAX_INPUT_CHARS', 24_000)),
    },
    scrapesDir: path.resolve(
      /** @type {string} */ (overrides.scrapesDir ?? process.env.BROWSERD_SCRAPES_DIR ?? path.join(ROOT, 'scrapes')),
    ),
    defaultTimeoutMs: Number(overrides.defaultTimeoutMs ?? intEnv('BROWSERD_TIMEOUT_MS', 30000)),
    navigationTimeoutMs: Number(overrides.navigationTimeoutMs ?? intEnv('BROWSERD_NAV_TIMEOUT_MS', 45000)),
    logFile: path.join(dataDir, 'browserd.log'),
    chromeLogFile: path.join(dataDir, 'chrome.log'),
    pidFile: path.join(dataDir, 'browserd.pid'),
    mcpInstructions:
      'Chrome-based browsing for agents. Use browser_open first, then browser_search or browser_navigate. ' +
      'browser_snapshot lists interactive elements with stable refs; browser_click/browser_type accept those refs. ' +
      'browser_source returns the full HTML of the loaded page (saved to a file when large). ' +
      'browser_parse extracts metadata, headings, links, tables, forms, JSON-LD and main text. ' +
      'browser_images lists page images and can download them; browser_download_image saves one by index/URL/selector. ' +
      'browser_attach connects to an existing Chrome CDP endpoint; browser_profiles manages generic Chrome user-data-dirs; ' +
      'browser_sessions saves/restores tabs; browser_ocr runs bundled Tesseract OCR on screenshots or image files; ' +
      'browser_screenshot supports annotate:true for numbered visual marks. ' +
      'browser_scrape saves a full page bundle (HTML, DOM, Markdown, parse, frames, shadow DOM, images, network bodies, cookies, screenshot); ' +
      'browser_crawl follows same-domain links with depth/page limits. ' +
      'browser_log writes an agent log line for a tab into the panel log tail; ' +
      'browser_tabs reports open tabs plus recent closures; a tab closed manually in the panel has closedBy=user, and browser_close records closedBy=agent. ' +
      'browser_extract extracts schema-shaped JSON via DOM, meta, JSON-LD and an optional LLM fallback. ' +
      'browser_batch runs queued jobs with 1-6 parallel tabs, per-domain rate limits, retries, checkpoints/resume, list-detail scenarios, artifacts, JSON/CSV export and webhooks. ' +
      'Each batch task may set profile, and browser_open accepts profile, so up to six different browser profiles can work at the same time; one profile is one browser session (for example one Django login). ' +
      'browser_vision runs local YOLOS object detection + Places365 scene recognition (no cloud); models are bundled, load lazily on first use and auto-unload after idle (action=enable/disable/status available). ' +
      'When the user says to close the browser, call browser_shutdown: it closes the AI Browser tab in the DSH panel and shuts Chrome down. ' +
      'browser_close only closes one Chrome tab and leaves the panel open. ' +
      'The DSH right-Sidebar AI Browser is a custom tab registered by the client plugin (the built-in iframe browser is disabled); ' +
      'browser_open returns liveUrl for the live page. HTTP(S) links from chat open the AI Browser tab and navigate the real Chrome, not an external browser. ' +
      'The panel opens in the current chat only when a browser tool is used there, never just because the user clicked a chat, and never as a separate window. ' +
      'browser_captcha detects and clicks captcha checkboxes; image challenges need a human in the visible window. ' +
      'Screenshots and downloaded images are saved as file paths that can be opened with read_image.',
  };
  return config;
}

export function ensureDirs(config) {
  for (const dir of [
    config.dataDir,
    config.profileDir,
    config.pagesDir,
    config.screenshotsDir,
    config.downloadsDir,
    config.imagesDir,
    config.scrapesDir,
    config.jobsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
