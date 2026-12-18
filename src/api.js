import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from './mcp.js';
import { BrowserdClient } from './client.js';
import { BatchManager } from './batch.js';
import { HttpError, badRequest } from './errors.js';

const MAX_BODY = 8 * 1024 * 1024;

function sendJson(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, value, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(value),
    'cache-control': 'no-store',
  });
  res.end(value);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, `request body exceeds ${MAX_BODY} bytes`);
    chunks.push(chunk);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('invalid JSON body');
  }
}

const truthy = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const num = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const queryOf = (url) => Object.fromEntries(url.searchParams.entries());

/**
 * REST API for the browser service, plus MCP over Streamable HTTP at /mcp.
 * @param {import('./session.js').BrowserSession} session
 * @param {ReturnType<import('./config.js').loadConfig>} config
 */
export function createApiServer(session, config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const batch = new BatchManager(session, config);
  const selfClient = new BrowserdClient({
    config,
    baseUrl: `http://127.0.0.1:${config.port}`,
    autoStart: false,
    timeoutMs: 180_000,
  });

  async function handleMcp(req, res, body) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'MCP Streamable HTTP accepts POST only on this endpoint' }, { allow: 'POST' });
      return;
    }
    if (body === undefined) {
      sendJson(res, 400, { error: 'MCP request body is required' });
      return;
    }
    const server = createMcpServer(selfClient, config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const query = queryOf(url);

    try {
      if (pathname === '/healthz') {
        const chrome = await session.chrome.status();
        sendJson(res, 200, {
          ok: true,
          name: 'browserd',
          version: '1.5.0',
          pid: process.pid,
          cdpPort: chrome.cdpPort,
          chromeRunning: chrome.running,
          profile: session.profiles.current().name,
          live: `http://127.0.0.1:${config.port}/live`,
        });
        return;
      }

      if (config.token) {
        const auth = req.headers.authorization ?? '';
        const supplied = auth.replace(/^Bearer\s+/i, '').trim();
        if (supplied !== config.token) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
      }

      if (pathname === '/mcp') {
        const body = await readBody(req);
        await handleMcp(req, res, body);
        return;
      }

      if ((pathname === '/' || pathname === '/live') && req.method === 'GET') {
        const file = path.join(config.root, 'src', pathname === '/live' ? 'live.html' : 'dashboard.html');
        if (fs.existsSync(file)) {
          sendText(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8');
        } else {
          sendJson(res, 200, { name: 'browserd', endpoints: '/v1/*', mcp: '/mcp' });
        }
        return;
      }

      const body = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '') ? await readBody(req) : undefined;
      const params = { ...query, ...(body ?? {}) };

      // Requests from the live panel carry this header. Everything else on /v1
      // is agent/automation activity and lets the panel show "Take control".
      const fromLivePanel =
        req.headers['x-aibrowser-panel'] === '1' ||
        /\/live(?:\?|$)/.test(String(req.headers.referer ?? ''));
      const panelControl = pathname === '/v1/panel/open' || pathname === '/v1/panel/close';
      if (pathname.startsWith('/v1/') && !fromLivePanel && !panelControl) {
        const sessionId = String(req.headers['x-aibrowser-session-id'] ?? '').trim();
        if (sessionId && pathname !== '/v1/close' && pathname !== '/v1/panel/close') {
          session.notePanelOpen(sessionId);
        }
        session.markAgentActivity(1);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          session.markAgentActivity(-1);
        };
        res.once('finish', release);
        res.once('close', release);
      }

      if (pathname === '/v1/panel/open' && req.method === 'GET') {
        sendJson(res, 200, { open: session.takePanelOpen(params.sessionId) });
        return;
      }

      if (pathname === '/v1/health' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          chrome: await session.chrome.status(),
          tabs: session.tabs.size,
          activeTabId: session.activeTabId,
          startedAt: session.startedAt,
          paths: {
            pages: config.pagesDir,
            screenshots: config.screenshotsDir,
            downloads: config.downloadsDir,
            images: config.imagesDir,
            profile: config.profileDir,
            profiles: path.join(config.dataDir, 'profiles'),
            tabSessions: path.join(config.dataDir, 'tab-sessions'),
          },
        });
        return;
      }

      if (pathname === '/v1/open' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.open({ url: params.url, newTab: truthy(params.newTab), profile: params.profile }),
        );
        return;
      }

      if (pathname === '/v1/navigate' && req.method === 'POST') {
        sendJson(res, 200, await session.navigate({ url: params.url, tabId: params.tabId, waitUntil: params.waitUntil }));
        return;
      }

      if (pathname === '/v1/extract' && (req.method === 'GET' || req.method === 'POST')) {
        let schema = params.schema;
        if (typeof schema === 'string') {
          try {
            schema = JSON.parse(schema);
          } catch {
            throw badRequest('schema must be a JSON object');
          }
        }
        sendJson(
          res,
          200,
          await session.extract({
            tabId: params.tabId,
            url: params.url,
            schema,
            llmFallback: truthy(params.llmFallback, true),
            mode: params.mode,
            save: truthy(params.save),
            maxTextChars: params.maxTextChars,
          }),
        );
        return;
      }

      if (pathname === '/v1/tabs' && req.method === 'GET') {
        sendJson(res, 200, await session.tabsList());
        return;
      }

      if (pathname === '/v1/closed' && req.method === 'GET') {
        sendJson(
          res,
          200,
          await session.closedList({
            limit: num(params.limit, 20),
            since: num(params.since, 0),
            by: params.by,
          }),
        );
        return;
      }

      if (pathname === '/v1/select' && req.method === 'POST') {
        sendJson(res, 200, await session.selectTab({ tabId: params.tabId }));
        return;
      }

      if (pathname === '/v1/state' && req.method === 'GET') {
        const state = await session.state({ tabId: params.tabId });
        state.agentActive = session.isAgentActive();
        state.panelClose = session.panelCloseActive;
        sendJson(res, 200, state);
        return;
      }

      if (pathname === '/v1/vision' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.vision({
            tabId: params.tabId,
            selector: params.selector,
            fullPage: truthy(params.fullPage),
            imagePath: params.imagePath,
            threshold: num(params.threshold, 0.35),
            topk: num(params.topk, 8),
            includeOcr: truthy(params.includeOcr, true),
            lang: params.lang,
            action: params.action,
          }),
        );
        return;
      }

      if (pathname === '/v1/scrape' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.scrape({
            tabId: params.tabId,
            url: params.url,
            newTab: truthy(params.newTab),
            scrollToLoad: truthy(params.scrollToLoad),
            maxScrolls: num(params.maxScrolls, 10),
            scrollDelayMs: num(params.scrollDelayMs, 350),
            waitForSelector: params.waitForSelector,
            waitMs: num(params.waitMs, 0),
            includeHtml: truthy(params.includeHtml, true),
            includeDom: truthy(params.includeDom, true),
            includeText: truthy(params.includeText, true),
            includeMarkdown: truthy(params.includeMarkdown, true),
            includeParse: truthy(params.includeParse, true),
            includeImages: truthy(params.includeImages, true),
            includeFrames: truthy(params.includeFrames, true),
            includeNetwork: truthy(params.includeNetwork, true),
            includeNetworkBodies: truthy(params.includeNetworkBodies, true),
            includeCookies: truthy(params.includeCookies, true),
            includeScreenshot: truthy(params.includeScreenshot, true),
            fullPage: truthy(params.fullPage),
            annotate: truthy(params.annotate),
            downloadImages: truthy(params.downloadImages),
            maxImages: num(params.maxImages, 100),
            maxNetwork: num(params.maxNetwork, 200),
            save: truthy(params.save, true),
            directory: params.directory,
            inline: truthy(params.inline),
          }),
        );
        return;
      }

      if (pathname === '/v1/crawl' && (req.method === 'GET' || req.method === 'POST')) {
        const rawUrls = params.urls;
        const urls = Array.isArray(rawUrls)
          ? rawUrls
          : typeof rawUrls === 'string' && rawUrls.trim()
            ? rawUrls.split(',').map((value) => value.trim()).filter(Boolean)
            : undefined;
        sendJson(
          res,
          200,
          await session.crawl({
            url: params.url,
            urls,
            maxPages: num(params.maxPages, 5),
            maxDepth: num(params.maxDepth, 1),
            sameDomain: truthy(params.sameDomain, true),
            delayMs: num(params.delayMs, 800),
            includePattern: params.includePattern,
            excludePattern: params.excludePattern,
            linkSelector: params.linkSelector,
            tabId: params.tabId,
            scrollToLoad: truthy(params.scrollToLoad),
            waitForSelector: params.waitForSelector,
            waitMs: num(params.waitMs, 0),
            save: truthy(params.save, true),
            directory: params.directory,
          }),
        );
        return;
      }

      if (pathname === '/v1/attach' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.attach({
            action: params.action ?? (req.method === 'GET' ? 'status' : 'attach'),
            cdpUrl: params.cdpUrl,
            host: params.host,
            port: num(params.port, undefined),
          }),
        );
        return;
      }

      if (pathname === '/v1/profiles' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.profilesAction({
            action: params.action ?? 'list',
            name: params.name,
            sourceDir: params.sourceDir,
            force: truthy(params.force),
          }),
        );
        return;
      }

      if (pathname === '/v1/sessions' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.sessionsAction({
            action: params.action ?? 'list',
            name: params.name,
            replace: truthy(params.replace),
          }),
        );
        return;
      }

      if (pathname === '/v1/ocr' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.ocr({
            tabId: params.tabId,
            selector: params.selector,
            fullPage: truthy(params.fullPage),
            imagePath: params.imagePath,
            lang: params.lang,
            psm: params.psm === undefined || params.psm === '' ? undefined : num(params.psm, undefined),
          }),
        );
        return;
      }

      if (pathname === '/v1/parse' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.parse({
            tabId: params.tabId,
            includeMeta: truthy(params.includeMeta, true),
            includeText: truthy(params.includeText, true),
            includeLinks: truthy(params.includeLinks, true),
            includeImages: truthy(params.includeImages, true),
            includeTables: truthy(params.includeTables, true),
            includeForms: truthy(params.includeForms, true),
            includeJsonLd: truthy(params.includeJsonLd, true),
            maxLinks: num(params.maxLinks, 200),
            maxImages: num(params.maxImages, 50),
            maxTables: num(params.maxTables, 10),
            maxTextChars: num(params.maxTextChars, 12_000),
            save: truthy(params.save, true),
          }),
        );
        return;
      }

      if (pathname === '/v1/images' && (req.method === 'GET' || req.method === 'POST')) {
        sendJson(
          res,
          200,
          await session.images({
            tabId: params.tabId,
            maxImages: num(params.maxImages, 50),
            download: truthy(params.download),
            maxDownloads: num(params.maxDownloads, 10),
            minWidth: num(params.minWidth, 0),
            minHeight: num(params.minHeight, 0),
            includeBackground: truthy(params.includeBackground, true),
          }),
        );
        return;
      }

      if (pathname === '/v1/download-image' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.downloadImage({
            tabId: params.tabId,
            index: params.index,
            url: params.url,
            selector: params.selector,
            name: params.name,
          }),
        );
        return;
      }

      if (pathname === '/v1/captcha' && req.method === 'GET') {
        sendJson(
          res,
          200,
          await session.captchaAction({
            tabId: params.tabId,
            action: 'status',
            screenshot: truthy(params.screenshot),
          }),
        );
        return;
      }

      if (pathname === '/v1/captcha' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.captchaAction({
            tabId: params.tabId,
            action: params.action ?? 'status',
            timeoutMs: num(params.timeoutMs, 60_000),
            screenshot: truthy(params.screenshot),
          }),
        );
        return;
      }

      if (pathname === '/v1/captcha/solve' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.captchaAction({
            tabId: params.tabId,
            action: 'solve',
            timeoutMs: num(params.timeoutMs, 8_000),
            screenshot: truthy(params.screenshot),
          }),
        );
        return;
      }

      if (pathname === '/v1/captcha/wait' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.captchaAction({
            tabId: params.tabId,
            action: 'wait',
            timeoutMs: num(params.timeoutMs, 60_000),
            screenshot: truthy(params.screenshot),
          }),
        );
        return;
      }

      if (pathname === '/v1/source' && req.method === 'GET') {
        const result = await session.source({
          tabId: params.tabId,
          format: params.format,
          selector: params.selector,
          save: truthy(params.save, true),
          maxChars: num(params.maxChars, undefined),
        });
        if (truthy(params.inline)) {
          sendText(res, 200, result.content, result.format === 'text' ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8');
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/v1/snapshot' && req.method === 'GET') {
        sendJson(
          res,
          200,
          await session.snapshot({
            tabId: params.tabId,
            maxElements: num(params.maxElements, 120),
            includeText: truthy(params.includeText, true),
            textLimit: num(params.textLimit, 12_000),
          }),
        );
        return;
      }

      if (pathname === '/v1/click' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.click({
            tabId: params.tabId,
            ref: params.ref,
            selector: params.selector,
            text: params.text,
            x: num(params.x, undefined),
            y: num(params.y, undefined),
            button: params.button,
            clickCount: num(params.clickCount, 1),
            timeout: num(params.timeout, undefined),
            direct: truthy(params.direct),
            fast: truthy(params.fast),
          }),
        );
        return;
      }

      if (pathname === '/v1/type' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.type({
            tabId: params.tabId,
            ref: params.ref,
            selector: params.selector,
            text: params.text,
            submit: truthy(params.submit),
            clear: truthy(params.clear, true),
            delayMs: num(params.delayMs, undefined),
          }),
        );
        return;
      }

      if (pathname === '/v1/hover' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.hover({
            tabId: params.tabId,
            x: num(params.x, 0),
            y: num(params.y, 0),
            keepActive: truthy(params.keepActive),
          }),
        );
        return;
      }

      if (pathname === '/v1/keyboard' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.keyboard({
            tabId: params.tabId,
            text: params.text,
            key: params.key,
            delayMs: num(params.delayMs, 0),
          }),
        );
        return;
      }

      if (pathname === '/v1/press' && req.method === 'POST') {
        sendJson(res, 200, await session.press({ tabId: params.tabId, key: params.key }));
        return;
      }

      if (pathname === '/v1/scroll' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.scroll({
            tabId: params.tabId,
            dy: num(params.dy, 600),
            dx: num(params.dx, 0),
            smooth: truthy(params.smooth),
            fast: truthy(params.fast),
            keepActive: truthy(params.keepActive),
          }),
        );
        return;
      }

      if (pathname === '/v1/eval' && req.method === 'POST') {
        sendJson(res, 200, await session.eval({ tabId: params.tabId, script: params.script, timeout: num(params.timeout, undefined) }));
        return;
      }

      if (pathname === '/v1/wait' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.wait({
            tabId: params.tabId,
            selector: params.selector,
            text: params.text,
            urlContains: params.urlContains,
            timeoutMs: num(params.timeoutMs, 15_000),
            state: params.state,
            networkIdle: truthy(params.networkIdle),
          }),
        );
        return;
      }

      if (pathname === '/v1/screenshot' && (req.method === 'POST' || req.method === 'GET')) {
        const result = await session.screenshot({
          tabId: params.tabId,
          fullPage: truthy(params.fullPage),
          selector: params.selector,
          inline: truthy(params.inline),
          format: params.format ?? params.type,
          quality: params.quality,
          annotate: truthy(params.annotate),
          maxMarks: num(params.maxMarks, 60),
          save: truthy(params.save, true),
          keepActive: truthy(params.keepActive),
        });
        if (truthy(params.inline)) {
          const buffer = Buffer.from(result.base64, 'base64');
          res.writeHead(200, {
            'content-type': result.mimeType || 'image/png',
            'content-length': buffer.length,
            'cache-control': 'no-store',
          });
          res.end(buffer);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/v1/network' && req.method === 'GET') {
        sendJson(
          res,
          200,
          await session.network({
            tabId: params.tabId,
            limit: num(params.limit, 100),
            filter: params.filter,
            includeStatic: truthy(params.includeStatic, true),
            includeBodies: truthy(params.includeBodies, true),
          }),
        );
        return;
      }

      if (pathname === '/v1/log' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.log({
            tabId: params.tabId,
            message: params.message,
            level: params.level,
            data: params.data,
          }),
        );
        return;
      }

      if (pathname === '/v1/console' && req.method === 'GET') {
        sendJson(
          res,
          200,
          await session.consoleLogs({ tabId: params.tabId, limit: num(params.limit, 100), all: truthy(params.all) }),
        );
        return;
      }

      if (pathname === '/v1/cookies' && req.method === 'GET') {
        sendJson(res, 200, await session.cookies({ tabId: params.tabId, urls: params.urls }));
        return;
      }

      if (pathname === '/v1/cookies' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.setCookies({ cookies: params.cookies, tabId: params.tabId, profile: params.profile }),
        );
        return;
      }

      if (pathname === '/v1/search' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.search({
            query: params.query,
            engine: params.engine,
            maxResults: num(params.maxResults, 10),
            tabId: params.tabId,
            screenshot: truthy(params.screenshot, false),
            captchaMode: params.captchaMode,
          }),
        );
        return;
      }

      if (pathname === '/v1/jobs' && req.method === 'GET') {
        sendJson(res, 200, { jobs: await batch.list() });
        return;
      }

      if (pathname === '/v1/jobs' && req.method === 'POST') {
        sendJson(res, 200, await batch.create(params));
        return;
      }

      const jobMatch = pathname.match(/^\/v1\/jobs\/([^/]+)(?:\/(stop|resume|export))?$/);
      if (jobMatch) {
        const jobId = decodeURIComponent(jobMatch[1]);
        const action = jobMatch[2];
        if (!action && req.method === 'GET') {
          sendJson(res, 200, await batch.status(jobId, { includeTasks: truthy(params.tasks, true) }));
          return;
        }
        if (!action && req.method === 'DELETE') {
          sendJson(res, 200, await batch.remove(jobId));
          return;
        }
        if (action === 'stop' && req.method === 'POST') {
          sendJson(res, 200, await batch.stop(jobId, { timeoutMs: num(params.timeoutMs, 15_000) }));
          return;
        }
        if (action === 'resume' && req.method === 'POST') {
          sendJson(res, 200, await batch.resume(jobId, { concurrency: params.concurrency }));
          return;
        }
        if (action === 'export' && (req.method === 'GET' || req.method === 'POST')) {
          const exported = await batch.export(jobId, params.format);
          if (truthy(params.download)) {
            res.writeHead(200, {
              'content-type': exported.contentType,
              'content-disposition': `attachment; filename="${exported.fileName}"`,
              'cache-control': 'no-store',
            });
            res.end(exported.content);
          } else {
            sendJson(res, 200, exported);
          }
          return;
        }
      }

      if (pathname === '/v1/close' && req.method === 'POST') {
        sendJson(
          res,
          200,
          await session.closeTab({ tabId: params.tabId, reason: fromLivePanel ? 'user' : 'agent' }),
        );
        return;
      }

      if (pathname === '/v1/panel/close' && req.method === 'POST') {
        sendJson(res, 200, session.requestPanelClose({ delayMs: num(params.delayMs, 5000) }));
        return;
      }

      if (pathname === '/v1/shutdown' && req.method === 'POST') {
        await batch.shutdown();
        await session.shutdown();
        sendJson(res, 200, { ok: true, chrome: 'closed' });
        return;
      }

      sendJson(res, 404, { error: `no route for ${req.method} ${pathname}` });
    } catch (error) {
      const status =
        error instanceof HttpError
          ? error.status
          : Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
            ? error.status
            : error?.name === 'TimeoutError'
              ? 504
              : 500;
      const message = error?.message ?? String(error);
      if (process.env.BROWSERD_DEBUG) console.error('[browserd]', error);
      if (!res.headersSent) {
        sendJson(res, status, {
          error: message,
          ...(error instanceof HttpError && error.details ? { details: error.details } : {}),
          ...(process.env.BROWSERD_DEBUG && status >= 500 ? { stack: error?.stack } : {}),
        });
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 180_000;
  server.headersTimeout = 200_000;
  server.keepAliveTimeout = 65_000;
  server.batch = batch;
  return server;
}
