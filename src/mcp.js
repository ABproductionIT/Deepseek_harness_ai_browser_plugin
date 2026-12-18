import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });
const json = (value) => text(JSON.stringify(value, null, 2));
const failure = (error) => ({
  content: [{ type: 'text', text: `Error: ${error?.message ?? String(error)}` }],
  isError: true,
});

const MAX_SOURCE_CHARS = 400_000;

/**
 * Build an MCP server whose tools proxy to the browserd REST API. One instance
 * is cheap: no Chrome process is touched until the first tool call.
 * @param {{ request: Function }} client
 * @param {ReturnType<import('./config.js').loadConfig>} config
 */
export function createMcpServer(client, config) {
  const server = new McpServer(
    { name: 'aibrowser', version: '1.5.0' },
    {
      instructions: config.mcpInstructions,
    },
  );

  const call = (method, path, body, options) => client.request(method, path, body, options);
  const wrap = (handler) => async (args) => {
    try {
      return await handler(args ?? {});
    } catch (error) {
      return failure(error);
    }
  };

  server.registerTool(
    'browser_open',
    {
      title: 'Open Chrome',
      description:
        'Start (or attach to) the real Chrome browser and open a tab. Call this before other browser tools. ' +
        'Chrome is a normal persistent-profile window visible on the desktop; the first call may take a few seconds.',
      inputSchema: {
        url: z.string().optional().describe('Page to open. Omit for a blank tab.'),
        newTab: z.boolean().optional().describe('Always create a new tab instead of reusing the active one.'),
        profile: z.string().optional().describe('Chrome profile for the tab; defaults to the current profile.'),
      },
    },
    wrap(async ({ url, newTab, profile }) => {
      const result = await call('POST', '/v1/open', { url, newTab, profile });
      return json(result);
    }),
  );

  server.registerTool(
    'browser_navigate',
    {
      title: 'Navigate',
      description: 'Navigate a tab to a URL and wait for the document to load. Returns final URL, title and HTTP status.',
      inputSchema: {
        url: z.string().describe('Absolute URL or bare hostname (https is assumed).'),
        tabId: z.string().optional().describe('Target tab id; defaults to the active tab.'),
        waitUntil: z
          .enum(['domcontentloaded', 'load', 'networkidle', 'commit'])
          .optional()
          .describe('Playwright load state; default domcontentloaded.'),
      },
    },
    wrap(async ({ url, tabId, waitUntil }) => json(await call('POST', '/v1/navigate', { url, tabId, waitUntil }))),
  );

  server.registerTool(
    'browser_search',
    {
      title: 'Search the web',
      description:
        'Search Google (default), Bing or DuckDuckGo through the visible browser UI: the query is typed with human timing. ' +
        'Returns structured results plus the saved full HTML source. Captcha challenges are reported, never bypassed.',
      inputSchema: {
        query: z.string().describe('Search query.'),
        engine: z.enum(['google', 'bing', 'duckduckgo']).optional().describe('Default google.'),
        maxResults: z.number().int().min(1).max(30).optional().describe('Default 10.'),
        tabId: z.string().optional(),
        screenshot: z.boolean().optional().describe('Save a screenshot of the result page (captcha shots are always saved).'),
        captchaMode: z.enum(['auto', 'off']).optional().describe('auto (default) tries the captcha checkbox; off only reports it.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/search', args))),
  );

  server.registerTool(
    'browser_captcha',
    {
      title: 'Captcha status',
      description:
        'Detect and handle an in-browser captcha. action=status reports the widget type; action=solve clicks the ' +
        '"I am not a robot" checkbox with a human pointer (reCAPTCHA, hCaptcha, Turnstile, Google /sorry); action=wait ' +
        'polls until it disappears. Image/slider challenges are not solved automatically: finish them in the visible Chrome window.',
      inputSchema: {
        action: z.enum(['status', 'solve', 'wait']).optional().describe('Default status.'),
        tabId: z.string().optional(),
        timeoutMs: z.number().int().min(0).max(300_000).optional().describe('solve default 8000; wait default 60000.'),
        screenshot: z.boolean().optional().describe('Save a screenshot when a captcha is present.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/captcha', args))),
  );

  server.registerTool(
    'browser_vision',
    {
      title: 'Local vision',
      description:
        'Local object detection + scene recognition, no cloud. YOLOS-tiny detects COCO objects with boxes; ' +
        'Places365 classifies the scene/place. Works on the current screenshot, an element screenshot or an imagePath file. ' +
        'Models are bundled and load lazily; they auto-unload after idle. action=enable/disable/status lets the agent manage them explicitly. includeOcr adds Tesseract text.',
      inputSchema: {
        tabId: z.string().optional(),
        selector: z.string().optional(),
        fullPage: z.boolean().optional(),
        imagePath: z.string().optional(),
        threshold: z.number().min(0.05).max(0.95).optional().describe('Object confidence; default 0.35.'),
        topk: z.number().int().min(1).max(20).optional().describe('Scene labels; default 8.'),
        includeOcr: z.boolean().optional().describe('Include Tesseract text; default true.'),
        lang: z.string().optional(),
        action: z.enum(['analyze', 'enable', 'disable', 'status']).optional().describe('Default analyze. Enable/disable/status manage the local models; analyze auto-loads them.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/vision', args))),
  );

  server.registerTool(
    'browser_scrape',
    {
      title: 'Scrape page',
      description:
        'Full page scrape into one directory: raw HTML, DOM, text, readability Markdown, structured parse, frames, shadow roots, ' +
        'images, network bodies, cookies, headers and screenshot. Returns a manifest plus links; files are saved under scrapes/.',
      inputSchema: {
        tabId: z.string().optional(),
        url: z.string().optional().describe('Navigate first; otherwise scrape the active tab.'),
        newTab: z.boolean().optional(),
        scrollToLoad: z.boolean().optional().describe('Scroll to the bottom repeatedly to trigger lazy/infinite content.'),
        maxScrolls: z.number().int().min(1).max(100).optional(),
        scrollDelayMs: z.number().int().min(0).max(10_000).optional(),
        waitForSelector: z.string().optional(),
        waitMs: z.number().int().min(0).max(60_000).optional(),
        includeHtml: z.boolean().optional(),
        includeDom: z.boolean().optional(),
        includeText: z.boolean().optional(),
        includeMarkdown: z.boolean().optional(),
        includeParse: z.boolean().optional(),
        includeImages: z.boolean().optional(),
        includeFrames: z.boolean().optional(),
        includeNetwork: z.boolean().optional(),
        includeNetworkBodies: z.boolean().optional(),
        includeCookies: z.boolean().optional(),
        includeScreenshot: z.boolean().optional(),
        fullPage: z.boolean().optional(),
        annotate: z.boolean().optional(),
        downloadImages: z.boolean().optional(),
        maxImages: z.number().int().min(0).max(1000).optional(),
        maxNetwork: z.number().int().min(1).max(500).optional(),
        save: z.boolean().optional().describe('Default true; false returns content inline.'),
        directory: z.string().optional(),
        inline: z.boolean().optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/scrape', args))),
  );

  server.registerTool(
    'browser_crawl',
    {
      title: 'Crawl pages',
      description:
        'Breadth-first crawl from one or more URLs, scraping each page into its own directory. Same-domain and depth/page limits, ' +
        'include/exclude regex, optional link selector, delay. Writes crawl.json and index.jsonl.',
      inputSchema: {
        url: z.string().optional(),
        urls: z.array(z.string()).optional(),
        maxPages: z.number().int().min(1).max(500).optional().describe('Default 5.'),
        maxDepth: z.number().int().min(0).max(10).optional().describe('Default 1.'),
        sameDomain: z.boolean().optional(),
        delayMs: z.number().int().min(0).max(60_000).optional().describe('Default 800.'),
        includePattern: z.string().optional().describe('Regex; link must match.'),
        excludePattern: z.string().optional().describe('Regex; matching links are skipped.'),
        linkSelector: z.string().optional(),
        scrollToLoad: z.boolean().optional(),
        waitForSelector: z.string().optional(),
        waitMs: z.number().int().min(0).max(60_000).optional(),
        save: z.boolean().optional(),
        directory: z.string().optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/crawl', args))),
  );

  server.registerTool(
    'browser_attach',
    {
      title: 'Attach to Chrome',
      description:
        'Attach to any already-running Chrome/Chromium reaching its DevTools endpoint (real profile, logins, OSINT identities). ' +
        'No account provider required. detach leaves the foreign browser open; status reports the current mode.',
      inputSchema: {
        action: z.enum(['attach', 'detach', 'status']).optional().describe('Default attach.'),
        cdpUrl: z.string().optional().describe('e.g. http://127.0.0.1:9222'),
        host: z.string().optional().describe('Default 127.0.0.1.'),
        port: z.number().int().min(1).max(65535).optional().describe('CDP port; alternative to cdpUrl.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/attach', args))),
  );

  server.registerTool(
    'browser_profiles',
    {
      title: 'Chrome profiles',
      description:
        'Generic Chrome user-data-dir management: list, current, create, use, import (from a local Chrome profile), remove. ' +
        'Profiles hold cookies/localStorage/logins but are not tied to any account or provider. ' +
        'Multiple profiles can run at the same time; use profile on browser_open or on a batch task.',
      inputSchema: {
        action: z.enum(['list', 'current', 'create', 'use', 'import', 'remove']).optional().describe('Default list.'),
        name: z.string().optional().describe('Profile name (not for default; [A-Za-z0-9._-], max 64).'),
        sourceDir: z.string().optional().describe('Chrome user-data-dir (with Default/) or a single profile dir, for import.'),
        force: z.boolean().optional().describe('Replace an existing profile on import.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/profiles', args))),
  );

  server.registerTool(
    'browser_sessions',
    {
      title: 'Tab sessions',
      description:
        'Save, list, restore or delete sets of open tabs. Cookies and logins are in the profile; this stores the tab URLs and their profiles.',
      inputSchema: {
        action: z.enum(['save', 'list', 'restore', 'delete']).optional().describe('Default list.'),
        name: z.string().optional().describe('Session name ([A-Za-z0-9._-], max 64).'),
        replace: z.boolean().optional().describe('restore: close tabs that existed before the restore.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/sessions', args))),
  );

  server.registerTool(
    'browser_ocr',
    {
      title: 'OCR',
      description:
        'OCR the current page/element screenshot or an imagePath file. Bundled Tesseract data: eng, rus, hye; other languages fall back to tesseract.js download. ' +
        'Returns text, confidence, line boxes and the screenshot path.',
      inputSchema: {
        tabId: z.string().optional(),
        selector: z.string().optional().describe('OCR a screenshot of this element.'),
        fullPage: z.boolean().optional(),
        imagePath: z.string().optional().describe('OCR an existing local image instead of the page.'),
        lang: z.string().optional().describe('Default eng+rus+hye.'),
        psm: z.number().int().min(0).max(13).optional().describe('Tesseract page segmentation mode.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/ocr', args))),
  );

  server.registerTool(
    'browser_snapshot',
    {
      title: 'Page snapshot',
      description:
        'List visible interactive elements with stable refs, bounding boxes and a text preview of the page. ' +
        'Use the returned refs with browser_click and browser_type.',
      inputSchema: {
        tabId: z.string().optional(),
        maxElements: z.number().int().min(1).max(400).optional().describe('Default 120.'),
        includeText: z.boolean().optional().describe('Include visible page text (default true).'),
      },
    },
    wrap(async (args) => json(await call('GET', '/v1/snapshot', null, { query: args }))),
  );

  server.registerTool(
    'browser_source',
    {
      title: 'Page source',
      description:
        'Return the full source of the loaded page. format=html is the original document response, dom is the current DOM, ' +
        'text is visible text. The complete content is saved to disk; large output is truncated in the reply and the file path is returned.',
      inputSchema: {
        tabId: z.string().optional(),
        format: z.enum(['html', 'dom', 'text']).optional().describe('Default html.'),
        selector: z.string().optional().describe('Return outerHTML of one CSS selector instead.'),
        maxChars: z.number().int().min(0).max(MAX_SOURCE_CHARS).optional().describe('Inline truncation limit; default 60000.'),
        save: z.boolean().optional().describe('Save the full source to the pages directory (default true).'),
      },
    },
    wrap(async ({ maxChars = 60_000, ...args }) => {
      const result = await call('GET', '/v1/source', null, { query: { ...args, save: args.save ?? true } });
      const header = [
        `URL: ${result.url}`,
        `TITLE: ${result.title}`,
        `FORMAT: ${result.format}  HTTP: ${result.httpStatus ?? '?'}  CHARS: ${result.chars}`,
        `SAVED: ${result.path ?? '(not saved)'}`,
        result.chars > maxChars ? `NOTE: output truncated to ${maxChars} chars; read SAVED file for the complete source.` : null,
        '---',
      ]
        .filter(Boolean)
        .join('\n');
      return text(`${header}\n${result.content.slice(0, maxChars)}`);
    }),
  );

  server.registerTool(
    'browser_parse',
    {
      title: 'Parse page',
      description:
        'Structured parse of the loaded page: meta/OpenGraph/Twitter, canonical, favicon, headings, links, tables, ' +
        'forms, JSON-LD and visible main text. The full JSON is saved to the pages directory.',
      inputSchema: {
        tabId: z.string().optional(),
        includeMeta: z.boolean().optional(),
        includeText: z.boolean().optional(),
        includeLinks: z.boolean().optional(),
        includeImages: z.boolean().optional(),
        includeTables: z.boolean().optional(),
        includeForms: z.boolean().optional(),
        includeJsonLd: z.boolean().optional(),
        maxLinks: z.number().int().min(0).max(2000).optional().describe('Default 200.'),
        maxImages: z.number().int().min(0).max(500).optional().describe('Default 50.'),
        maxTables: z.number().int().min(0).max(100).optional().describe('Default 10.'),
        maxTextChars: z.number().int().min(0).max(200_000).optional().describe('Default 12000.'),
        save: z.boolean().optional().describe('Save JSON to pages/ (default true).'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/parse', args))),
  );

  server.registerTool(
    'browser_images',
    {
      title: 'List/download images',
      description:
        'List images on the page (img + CSS backgrounds) with URLs, alt text and sizes. Set download=true to save ' +
        'images to images/ using the page cookies/Referer; returns local paths, dimensions and MIME types.',
      inputSchema: {
        tabId: z.string().optional(),
        maxImages: z.number().int().min(1).max(500).optional().describe('Default 50.'),
        download: z.boolean().optional(),
        maxDownloads: z.number().int().min(1).max(200).optional().describe('Default 10.'),
        minWidth: z.number().int().min(0).optional(),
        minHeight: z.number().int().min(0).optional(),
        includeBackground: z.boolean().optional().describe('Include CSS background-image URLs (default true).'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/images', args))),
  );

  server.registerTool(
    'browser_download_image',
    {
      title: 'Download image',
      description:
        'Download one image by index from browser_images, by direct URL, or by a CSS selector (img or element with ' +
        'background-image). Saves to images/ and returns path and dimensions.',
      inputSchema: {
        tabId: z.string().optional(),
        index: z.number().int().min(0).optional(),
        url: z.string().optional(),
        selector: z.string().optional(),
        name: z.string().optional().describe('Optional filename base.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/download-image', args))),
  );

  server.registerTool(
    'browser_click',
    {
      title: 'Click',
      description:
        'Click an element by snapshot ref, CSS selector, visible text, or viewport coordinates. ' +
        'The pointer moves along a human-like path and the click waits for navigation.',
      inputSchema: {
        tabId: z.string().optional(),
        ref: z.string().optional().describe('Ref from browser_snapshot, e.g. "e12".'),
        selector: z.string().optional().describe('CSS selector.'),
        text: z.string().optional().describe('Visible text to click (first match).'),
        x: z.number().optional().describe('Viewport x coordinate (requires y).'),
        y: z.number().optional().describe('Viewport y coordinate (requires x).'),
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().int().min(1).max(3).optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/click', args))),
  );

  server.registerTool(
    'browser_type',
    {
      title: 'Type text',
      description:
        'Focus a field (ref, selector, or currently focused element) and type with human keystroke timing. ' +
        'Set submit=true to press Enter afterwards.',
      inputSchema: {
        tabId: z.string().optional(),
        ref: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().describe('Text to type.'),
        submit: z.boolean().optional(),
        clear: z.boolean().optional().describe('Clear the field first (default true).'),
        delayMs: z.number().int().min(0).max(1000).optional().describe('Base delay per character; default ~85ms.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/type', args))),
  );

  server.registerTool(
    'browser_press',
    {
      title: 'Press key',
      description: 'Press a keyboard key such as Enter, Tab, Escape, PageDown, or Control+L.',
      inputSchema: {
        key: z.string().describe('Playwright key name, e.g. "Enter" or "Control+L".'),
        tabId: z.string().optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/press', args))),
  );

  server.registerTool(
    'browser_scroll',
    {
      title: 'Scroll',
      description: 'Scroll the page with the mouse wheel and return the resulting scroll position.',
      inputSchema: {
        tabId: z.string().optional(),
        dy: z.number().optional().describe('Vertical pixels; positive scrolls down. Default 600.'),
        dx: z.number().optional(),
        smooth: z.boolean().optional().describe('Split the wheel movement into several ticks.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/scroll', args))),
  );

  server.registerTool(
    'browser_screenshot',
    {
      title: 'Screenshot',
      description:
        'Save a PNG screenshot and return its path. Set inline=true to also receive the image inline. ' +
        'The path can be opened with read_image.',
      inputSchema: {
        tabId: z.string().optional(),
        fullPage: z.boolean().optional(),
        selector: z.string().optional().describe('Capture one element instead of the viewport.'),
        inline: z.boolean().optional(),
        format: z.enum(['png', 'jpeg']).optional().describe('Default png.'),
        quality: z.number().int().min(1).max(100).optional().describe('JPEG quality.'),
        annotate: z.boolean().optional().describe('Draw numbered boxes over interactive elements; annotations map numbers to refs/bboxes.'),
        maxMarks: z.number().int().min(1).max(300).optional().describe('Default 60.'),
      },
    },
    wrap(async (args) => {
      const result = await call('POST', '/v1/screenshot', args);
      if (args?.inline && result.base64) {
        const { base64, ...metadata } = result;
        return {
          content: [
            { type: 'image', data: base64, mimeType: result.mimeType || 'image/png' },
            { type: 'text', text: JSON.stringify(metadata, null, 2) },
          ],
        };
      }
      return json(result);
    }),
  );

  server.registerTool(
    'browser_tabs',
    {
      title: 'List tabs',
      description:
        'List all open tabs with ids, URLs, titles, profiles and which one is active. ' +
        'Also return recent tab closures and manual closures by the user.',
      inputSchema: {},
    },
    wrap(async () => {
      const [tabs, chrome, closed, manualClosed] = await Promise.all([
        call('GET', '/v1/tabs'),
        call('GET', '/v1/health'),
        call('GET', '/v1/closed', null, { query: { limit: 10 } }),
        call('GET', '/v1/closed', null, { query: { limit: 10, by: 'user' } }),
      ]);
      return json({ tabs, chrome, closed, manualClosed });
    }),
  );

  server.registerTool(
    'browser_close',
    {
      title: 'Close tab',
      description:
        'Close one tab (defaults to the active tab) as an agent action. Chrome itself keeps running for the next session. ' +
        'The closure is recorded and reported by browser_tabs.',
      inputSchema: { tabId: z.string().optional() },
    },
    wrap(async (args) => json(await call('POST', '/v1/close', args))),
  );

  server.registerTool(
    'browser_shutdown',
    {
      title: 'Close AI Browser',
      description:
        'Close the whole AI Browser: closes the AI Browser tab in the DSH right Sidebar and shuts Chrome down. ' +
        'Use this when the user asks to close the browser, not browser_close (which only closes one Chrome tab).',
      inputSchema: {},
    },
    wrap(async () => json(await call('POST', '/v1/panel/close', {}))),
  );

  server.registerTool(
    'browser_eval',
    {
      title: 'Evaluate JavaScript',
      description:
        'Evaluate a JavaScript expression in the page (main world) and return the JSON result. ' +
        'Statement bodies are also accepted and wrapped in an async IIFE.',
      inputSchema: {
        script: z.string().describe('Expression such as "document.title" or statements with return.'),
        tabId: z.string().optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/eval', args))),
  );

  server.registerTool(
    'browser_network',
    {
      title: 'Network log',
      description: 'Recent requests and responses for a tab, including status, MIME type and failures.',
      inputSchema: {
        tabId: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional().describe('Default 100.'),
        filter: z.string().optional().describe('Only URLs containing this substring.'),
        includeStatic: z.boolean().optional().describe('Include images/fonts/css (default true).'),
        includeBodies: z.boolean().optional().describe('Include captured XHR/fetch/document response bodies (default true).'),
      },
    },
    wrap(async (args) => json(await call('GET', '/v1/network', null, { query: args }))),
  );

  server.registerTool(
    'browser_console',
    {
      title: 'Console log',
      description: 'Console messages and page errors captured for a tab.',
      inputSchema: { tabId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() },
    },
    wrap(async (args) => json(await call('GET', '/v1/console', null, { query: args }))),
  );

  server.registerTool(
    'browser_log',
    {
      title: 'Write a browser log line',
      description:
        'Write a log line into the AI Browser panel for a tab. Use it to record found data, missing data, and actions. The panel shows the tab number with each line.',
      inputSchema: {
        tabId: z.string().optional().describe('Tab for this log line; defaults to the active tab.'),
        message: z.string().describe('Text to show in the log.'),
        level: z.enum(['info', 'success', 'warning', 'error', 'action']).optional().describe('Default info.'),
        data: z.record(z.string(), z.any()).optional().describe('Optional structured details.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/log', args))),
  );

  server.registerTool(
    'browser_wait',
    {
      title: 'Wait',
      description: 'Wait for a selector, text, URL fragment, network idle, or a fixed delay.',
      inputSchema: {
        tabId: z.string().optional(),
        selector: z.string().optional(),
        text: z.string().optional(),
        urlContains: z.string().optional(),
        networkIdle: z.boolean().optional(),
        timeoutMs: z.number().int().min(0).max(120_000).optional().describe('Default 15000; also the fixed delay when nothing else is given.'),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/wait', args))),
  );

  server.registerTool(
    'browser_extract',
    {
      title: 'Extract structured data',
      description:
        'Extract JSON from the active page or a URL against a schema. Uses CSS selectors (x-extract hints or a field map), page meta and JSON-LD first, then an optional configured LLM fallback for missing fields.',
      inputSchema: {
        tabId: z.string().optional(),
        url: z.string().optional(),
        schema: z.record(z.string(), z.any()).describe('JSON Schema or field map.'),
        llmFallback: z.boolean().optional().describe('Default true.'),
        mode: z.enum(['dom', 'jsonld', 'hybrid']).optional(),
        save: z.boolean().optional(),
        maxTextChars: z.number().int().optional(),
      },
    },
    wrap(async (args) => json(await call('POST', '/v1/extract', args))),
  );

  server.registerTool(
    'browser_batch',
    {
      title: 'Batch jobs',
      description:
        'Create and manage background browser jobs: parallel tabs, per-domain rate limits, retries, checkpoints, resume, schema extraction, list→detail scenarios, artifacts, JSON/CSV export and webhooks. ' +
        'Set profile on the job or on each task to isolate browser sessions; tasks can run in different profiles concurrently.',
      inputSchema: {
        action: z.enum(['create', 'status', 'list', 'stop', 'resume', 'export', 'delete']).optional(),
        id: z.string().optional(),
        format: z.enum(['json', 'csv']).optional(),
        urls: z.array(z.string()).optional(),
        tasks: z
          .array(z.record(z.string(), z.any()))
          .optional()
          .describe('Task list; each task may include {url, id?, meta?, schema?, llmFallback?, profile?}.'),
        url: z.string().optional(),
        name: z.string().optional(),
        profile: z.string().optional().describe('Default Chrome profile for tasks that do not set one.'),
        concurrency: z.number().int().min(1).max(6).optional(),
        schema: z.record(z.string(), z.any()).optional(),
        llmFallback: z.boolean().optional(),
        rateLimit: z.record(z.string(), z.any()).optional(),
        maxAttempts: z.number().int().min(1).max(20).optional(),
        backoff: z.record(z.string(), z.any()).optional(),
        scenario: z.record(z.string(), z.any()).optional(),
        artifacts: z.record(z.string(), z.any()).optional(),
        captcha: z.record(z.string(), z.any()).optional(),
        webhook: z.record(z.string(), z.any()).optional(),
        waitUntil: z.enum(['domcontentloaded', 'load', 'networkidle', 'commit']).optional(),
        waitForSelector: z.string().optional(),
        waitMs: z.number().int().optional(),
        tasksOnly: z.boolean().optional(),
      },
    },
    wrap(async (args) => {
      const action = args?.action ?? 'create';
      if (action === 'list') return json(await call('GET', '/v1/jobs'));
      if (action === 'create') {
        const { action: _a, id: _i, format: _f, tasksOnly: _t, ...payload } = args ?? {};
        return json(await call('POST', '/v1/jobs', payload));
      }
      if (!args?.id) throw new Error(`browser_batch ${action} requires id`);
      const id = encodeURIComponent(args.id);
      if (action === 'status') return json(await call('GET', `/v1/jobs/${id}`, null, { query: { tasks: args.tasksOnly === true ? 1 : 0 } }));
      if (action === 'stop') return json(await call('POST', `/v1/jobs/${id}/stop`, {}));
      if (action === 'resume') return json(await call('POST', `/v1/jobs/${id}/resume`, args.concurrency ? { concurrency: args.concurrency } : {}));
      if (action === 'export') return json(await call('GET', `/v1/jobs/${id}/export`, null, { query: { format: args.format ?? 'json' } }));
      if (action === 'delete') return json(await call('DELETE', `/v1/jobs/${id}`, {}));
      throw new Error(`unsupported browser_batch action: ${action}`);
    }),
  );

  // Live resources: useful for MCP clients that prefer pull-based page state.
  server.registerResource(
    'current-page-source',
    'browser://current/source',
    { title: 'Current page HTML', description: 'Full HTML of the active tab (truncated to 200k chars).', mimeType: 'text/html' },
    async (uri) => {
      const result = await call('GET', '/v1/source', null, { query: { save: true } });
      return {
        contents: [{ uri: uri.href, mimeType: 'text/html', text: result.content.slice(0, 200_000) }],
      };
    },
  );

  server.registerResource(
    'current-page-text',
    'browser://current/text',
    { title: 'Current page text', description: 'Visible text of the active tab.', mimeType: 'text/plain' },
    async (uri) => {
      const result = await call('GET', '/v1/source', null, { query: { format: 'text' } });
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: result.content.slice(0, 100_000) }] };
    },
  );

  server.registerResource(
    'tabs',
    'browser://tabs',
    { title: 'Open tabs', description: 'Current tab list as JSON.', mimeType: 'application/json' },
    async (uri) => {
      const result = await call('GET', '/v1/tabs');
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(result, null, 2) }] };
    },
  );

  return server;
}
