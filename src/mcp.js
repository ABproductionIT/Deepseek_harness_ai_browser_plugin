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
    { name: 'aibrowser', version: '0.4.0' },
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
      },
    },
    wrap(async ({ url, newTab }) => {
      const result = await call('POST', '/v1/open', { url, newTab });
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
      },
    },
    wrap(async (args) => {
      const result = await call('POST', '/v1/screenshot', args);
      if (args?.inline && result.base64) {
        return {
          content: [
            { type: 'image', data: result.base64, mimeType: result.mimeType || 'image/png' },
            { type: 'text', text: `Screenshot saved to ${result.path} (${result.bytes} bytes)` },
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
      description: 'List all open tabs with ids, URLs, titles and which one is active.',
      inputSchema: {},
    },
    wrap(async () => json({ tabs: await call('GET', '/v1/tabs'), chrome: await call('GET', '/v1/health') })),
  );

  server.registerTool(
    'browser_close',
    {
      title: 'Close tab',
      description: 'Close one tab (defaults to the active tab). Chrome itself keeps running for the next session.',
      inputSchema: { tabId: z.string().optional() },
    },
    wrap(async (args) => json(await call('POST', '/v1/close', args))),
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
