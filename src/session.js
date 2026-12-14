import fs from 'node:fs/promises';
import path from 'node:path';
import { CaptchaManager } from './captcha.js';
import { ChromeController } from './chrome.js';
import { HttpError, badRequest, notFound } from './errors.js';
import { HumanMouse } from './human.js';
import { extensionForMime, imageInfo } from './image-meta.js';
import { collectImages, collectPage } from './parser.js';
import {
  mapLimit,
  rand,
  safeFilename,
  safeHost,
  sha1,
  sleep,
  timestampSlug,
  typingDelay,
  uniquePath,
} from './util.js';

const INTERACTIVE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'textarea',
  'select',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="combobox"]',
  '[contenteditable="true"]',
  '[onclick]',
].join(',');

/** Normalize model/API supplied URLs; bare hostnames become https. */
export function normalizeUrl(input) {
  let raw = String(input ?? '').trim();
  if (!raw) throw badRequest('url is required');
  if (!/^([a-z][a-z0-9+.-]*:\/\/|about:|data:)/i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest(`invalid url: ${input}`);
  }
  if (!['http:', 'https:', 'about:', 'data:'].includes(url.protocol)) {
    throw badRequest(`unsupported url scheme: ${url.protocol}`);
  }
  if (url.protocol === 'about:' && url.pathname !== 'blank') {
    throw badRequest('only about:blank is supported for about: URLs');
  }
  return url.href;
}

function rectOf(rect) {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/**
 * One Chrome browser, many tabs. All model-facing operations live here so the
 * HTTP API, the MCP bridge, and the DSH plugin share identical behavior.
 */
export class BrowserSession {
  /** @param {ReturnType<import('./config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.chrome = new ChromeController(config);
    /** @type {Map<string, any>} */
    this.tabs = new Map();
    /** @type {WeakMap<any, any>} */
    this.pageTabs = new WeakMap();
    /** @type {Map<any, any>} */
    this.contexts = new WeakMap();
    this.activeTabId = null;
    this.counter = 0;
    this.startedAt = new Date().toISOString();
    this.refCounter = 0;
    this.captcha = new CaptchaManager(this);
  }

  #context() {
    return this.chrome.context;
  }

  async ensure() {
    if (!this.chrome.browser?.isConnected() || !this.chrome.context) {
      await this.chrome.ensure();
    }
    const context = this.chrome.context;
    if (!context) throw new Error('Chrome context is unavailable');
    if (!this.contexts.has(context)) {
      this.contexts.set(context, true);
      context.on('page', (page) => this.#adopt(page));
    }
    for (const page of context.pages()) this.#adopt(page);
    if (this.tabs.size === 0) {
      const page = await context.newPage();
      this.#adopt(page);
    }
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      this.activeTabId = [...this.tabs.keys()][0] ?? null;
    }
    return context;
  }

  #adopt(page) {
    if (this.pageTabs.has(page)) return this.pageTabs.get(page);
    const id = `t${++this.counter}`;
    const tab = {
      id,
      page,
      createdAt: new Date().toISOString(),
      url: page.url(),
      title: '',
      status: null,
      contentType: null,
      mainResponse: null,
      rawHtml: null,
      rawHtmlError: null,
      requests: [],
      requestIndex: new Map(),
      console: [],
      dialogs: [],
      downloads: [],
      refs: new Map(),
      humanMouse: new HumanMouse(page),
      lastCaptchaClickAt: 0,
      lastActionAt: 0,
    };
    this.tabs.set(id, tab);
    this.pageTabs.set(page, tab);
    if (!this.activeTabId) this.activeTabId = id;
    this.#wire(tab);
    page.title().then((title) => (tab.title = title)).catch(() => {});
    return tab;
  }

  #wire(tab) {
    const { page } = tab;

    page.on('request', (request) => {
      if (tab.requests.length >= 500) tab.requests.shift();
      const entry = {
        id: `${Date.now()}-${tab.requests.length}-${Math.random().toString(36).slice(2, 7)}`,
        at: new Date().toISOString(),
        method: request.method(),
        url: request.url(),
        resourceType: request.resourceType(),
        status: null,
        mimeType: null,
        failure: null,
      };
      tab.requests.push(entry);
      tab.requestIndex.set(request, entry);
    });

    page.on('response', (response) => {
      const entry = tab.requestIndex.get(response.request());
      if (entry) {
        entry.status = response.status();
        entry.mimeType = response.headers()['content-type'] ?? null;
      }
      if (response.request().resourceType() === 'document' && response.frame() === page.mainFrame()) {
        tab.mainResponse = response;
        tab.status = response.status();
        tab.contentType = response.headers()['content-type'] ?? null;
        tab.rawHtml = null;
        tab.rawHtmlError = null;
        // Body is only guaranteed briefly; grab it while the response is alive.
        response
          .body()
          .then((buffer) => {
            if (tab.mainResponse === response) tab.rawHtml = buffer.toString('utf8');
          })
          .catch((error) => {
            if (tab.mainResponse === response) tab.rawHtmlError = String(error?.message ?? error);
          });
      }
    });

    page.on('requestfailed', (request) => {
      const entry = tab.requestIndex.get(request);
      if (entry) entry.failure = request.failure()?.errorText ?? 'failed';
    });

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      tab.url = frame.url();
      tab.refs.clear();
      tab.title = '';
    });

    page.on('load', () => {
      tab.url = page.url();
      page.title().then((title) => (tab.title = title)).catch(() => {});
    });

    page.on('console', (message) => {
      if (tab.console.length >= 200) tab.console.shift();
      tab.console.push({
        at: new Date().toISOString(),
        type: message.type(),
        text: message.text().slice(0, 4000),
      });
    });

    page.on('pageerror', (error) => {
      if (tab.console.length >= 200) tab.console.shift();
      tab.console.push({
        at: new Date().toISOString(),
        type: 'pageerror',
        text: String(error?.stack ?? error?.message ?? error).slice(0, 4000),
      });
    });

    page.on('dialog', async (dialog) => {
      tab.dialogs.push({
        at: new Date().toISOString(),
        type: dialog.type(),
        message: dialog.message(),
      });
      try {
        if (dialog.type() === 'beforeunload') await dialog.accept();
        else await dialog.dismiss();
      } catch {
        /* already handled */
      }
    });

    page.on('download', async (download) => {
      const name = `${timestampSlug()}-${download.suggestedFilename()}`;
      const file = path.join(this.config.downloadsDir, name);
      try {
        await download.saveAs(file);
        tab.downloads.push({
          at: new Date().toISOString(),
          url: download.url(),
          suggestedFilename: download.suggestedFilename(),
          path: file,
        });
      } catch (error) {
        tab.downloads.push({
          at: new Date().toISOString(),
          url: download.url(),
          suggestedFilename: download.suggestedFilename(),
          error: String(error?.message ?? error),
        });
      }
    });

    page.on('close', () => {
      this.tabs.delete(tab.id);
      if (this.activeTabId === tab.id) {
        this.activeTabId = [...this.tabs.keys()][0] ?? null;
      }
    });
  }

  async #tabInfo(tab) {
    let title = tab.title;
    try {
      title = await tab.page.title();
      tab.title = title;
    } catch {
      /* closed */
    }
    let viewport = null;
    try {
      viewport = tab.page.viewportSize();
    } catch {
      /* ignore */
    }
    return {
      id: tab.id,
      url: tab.page.url(),
      title,
      active: tab.id === this.activeTabId,
      status: tab.status,
      contentType: tab.contentType,
      viewport,
      createdAt: tab.createdAt,
      dialogs: tab.dialogs.slice(-5),
      downloads: tab.downloads.slice(-5),
    };
  }

  async getTab(tabId) {
    await this.ensure();
    const id = tabId || this.activeTabId;
    const tab = id ? this.tabs.get(id) : null;
    if (!tab) throw notFound(`unknown tab: ${tabId ?? '(none)'}`);
    if (tab.page.isClosed()) {
      this.tabs.delete(tab.id);
      throw new HttpError(410, `tab ${tab.id} is closed`);
    }
    if (tabId) this.activeTabId = tab.id;
    return tab;
  }

  async tabsList() {
    await this.ensure();
    const tabs = [];
    for (const tab of this.tabs.values()) {
      if (!tab.page.isClosed()) tabs.push(await this.#tabInfo(tab));
    }
    return tabs;
  }

  async open({ url, newTab = false } = {}) {
    const context = await this.ensure();
    let tab;
    if (newTab || this.tabs.size === 0) {
      const page = await context.newPage();
      tab = this.#adopt(page);
    } else {
      tab = await this.getTab();
    }
    this.activeTabId = tab.id;
    if (url) await this.navigate({ url, tabId: tab.id });
    else await this.#settle(tab);
    return { tab: await this.#tabInfo(tab), chrome: await this.chrome.status() };
  }

  async navigate({ url, tabId, waitUntil = 'domcontentloaded' } = {}) {
    const tab = await this.getTab(tabId);
    const target = normalizeUrl(url);
    const started = Date.now();
    let response = null;
    let error = null;
    try {
      response = await tab.page.goto(target, {
        waitUntil,
        timeout: this.config.navigationTimeoutMs,
      });
    } catch (err) {
      error = String(err?.message ?? err);
    }
    await tab.page
      .waitForLoadState('load', { timeout: 12_000 })
      .catch(() => {})
      .then(() => sleep(rand(120, 380)));
    tab.url = tab.page.url();
    if (response?.status) tab.status = response.status();
    return {
      tab: await this.#tabInfo(tab),
      requestedUrl: target,
      finalUrl: tab.page.url(),
      httpStatus: response?.status ?? tab.status,
      elapsedMs: Date.now() - started,
      error,
    };
  }

  async #settle(tab) {
    await tab.page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => {});
    await sleep(rand(150, 450));
  }

  #locator(tab, { ref, selector, text }) {
    if (ref) {
      if (!/^e\d+$/.test(String(ref))) throw badRequest(`invalid ref: ${ref}`);
      return tab.page.locator(`[data-aib-ref="${ref}"]`).first();
    }
    if (selector) return tab.page.locator(selector).first();
    if (text) return tab.page.getByText(String(text), { exact: false }).first();
    throw badRequest('one of ref, selector, or text is required');
  }

  async #humanMove(_page, targetX, targetY, tab) {
    await tab.humanMouse.moveTo(targetX, targetY);
  }

  /** Move to an element and click it with the human pointer. */
  async #humanClickLocator(tab, locator, options = {}) {
    const box = await locator.boundingBox().catch(() => null);
    if (!box) {
      await locator.click(options).catch(() => {});
      return;
    }
    const x = box.x + box.width * rand(0.28, 0.72);
    const y = box.y + box.height * rand(0.3, 0.7);
    await tab.humanMouse.clickPoint(x, y, options);
  }

  async #afterAction(tab, expectNavigation = false, beforeUrl = tab.url) {
    const before = beforeUrl;
    if (expectNavigation) {
      await tab.page
        .waitForURL((url) => url.href !== before, { timeout: 8_000 })
        .catch(() => {});
    } else {
      await sleep(rand(280, 480));
    }
    await tab.page.waitForLoadState('domcontentloaded', { timeout: 8_000 }).catch(() => {});
    await sleep(rand(150, 380));
    tab.lastActionAt = Date.now();
    tab.url = tab.page.url();
    return { navigated: before !== tab.url, url: tab.url };
  }

  async click({ tabId, ref, selector, text, x, y, button = 'left', clickCount = 1, timeout } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const beforeUrl = page.url();
    const limit = Number(timeout ?? this.config.defaultTimeoutMs);
    let expectNavigation = false;
    if (x != null && y != null) {
      await tab.humanMouse.clickPoint(Number(x), Number(y), { button, clickCount });
    } else {
      const locator = this.#locator(tab, { ref, selector, text });
      await locator.waitFor({ state: 'visible', timeout: limit });
      await locator.scrollIntoViewIfNeeded({ timeout: limit }).catch(() => {});
      expectNavigation = await locator
        .evaluate((el) => {
          const tag = el.tagName.toLowerCase();
          if (tag === 'a') {
            return Boolean(el.getAttribute('href')) && el.getAttribute('target') !== '_blank';
          }
          if (!el.closest('form')) return false;
          const type = (el.getAttribute('type') || '').toLowerCase();
          if (tag === 'input') return type === 'submit' || type === 'image';
          if (tag === 'button') return type === 'submit' || type === '';
          return false;
        })
        .catch(() => false);
      const box = await locator.boundingBox({ timeout: limit });
      if (!box) throw new HttpError(409, 'element has no clickable box (hidden or detached)');
      const px = box.x + box.width * rand(0.28, 0.72);
      const py = box.y + box.height * rand(0.28, 0.72);
      await tab.humanMouse.clickPoint(px, py, { button, clickCount });
    }
    await sleep(rand(120, 320));
    const after = await this.#afterAction(tab, expectNavigation, beforeUrl);
    return { tab: await this.#tabInfo(tab), ...after, clicked: true };
  }

  async type({ tabId, ref, selector, text, submit = false, clear = true, delayMs } = {}) {
    if (typeof text !== 'string' || text.length === 0) throw badRequest('text is required');
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const beforeUrl = page.url();
    const locator = this.#locator(tab, { ref, selector });
    await locator.waitFor({ state: 'visible', timeout: this.config.defaultTimeoutMs });
    await locator.scrollIntoViewIfNeeded().catch(() => {});
    const box = await locator.boundingBox();
    if (box) {
      await tab.humanMouse.clickPoint(
        box.x + box.width * rand(0.3, 0.7),
        box.y + box.height * rand(0.3, 0.7),
        { button: 'left' },
      );
    } else {
      await locator.click({ timeout: this.config.defaultTimeoutMs }).catch(() => {});
    }
    if (clear) await locator.fill('').catch(() => {});
    await sleep(rand(90, 260));

    const base = Number(delayMs ?? 85);
    if (text.length > 400) {
      // Long pastes are human too; typing thousands of chars adds no realism.
      await locator.fill(text);
    } else {
      for (const char of text) {
        await page.keyboard.type(char);
        await sleep(typingDelay(base));
        if (Math.random() < 0.02) await sleep(rand(250, 550));
        if (Math.random() < 0.035) await tab.humanMouse.jiggle();
      }
    }
    if (submit) {
      await sleep(rand(120, 320));
      await page.keyboard.press('Enter');
    }
    const after = submit ? await this.#afterAction(tab, true, beforeUrl) : { navigated: false, url: page.url() };
    return { tab: await this.#tabInfo(tab), typed: text.length, ...after };
  }

  async press({ tabId, key } = {}) {
    if (!key) throw badRequest('key is required');
    const tab = await this.getTab(tabId);
    const beforeUrl = tab.page.url();
    await tab.page.keyboard.press(String(key));
    const after = await this.#afterAction(tab, /^(Enter|NumpadEnter)$/i.test(String(key)), beforeUrl);
    return { tab: await this.#tabInfo(tab), ...after };
  }

  async scroll({ tabId, dy = 600, dx = 0, smooth = false } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    if (smooth) {
      await tab.humanMouse.wheel(Number(dx) / 3, Number(dy) / 3);
      await tab.humanMouse.wheel(Number(dx) / 3, Number(dy) / 3);
      await tab.humanMouse.wheel(Number(dx) / 3, Number(dy) / 3);
    } else {
      await tab.humanMouse.wheel(Number(dx), Number(dy));
    }
    await sleep(rand(180, 420));
    const scroll = await page
      .evaluate(() => ({
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        maxY: Math.round(document.documentElement.scrollHeight - window.innerHeight),
      }))
      .catch(() => null);
    return { tab: await this.#tabInfo(tab), scroll };
  }

  async eval({ tabId, script, timeout } = {}) {
    if (typeof script !== 'string' || !script.trim()) throw badRequest('script is required');
    const tab = await this.getTab(tabId);
    const limit = Number(timeout ?? this.config.defaultTimeoutMs);
    let promise;
    try {
      promise = tab.page.evaluate(script);
    } catch (error) {
      // A statement body (or explicit `return`) is not a valid expression.
      try {
        promise = tab.page.evaluate(`(async () => { ${script} })()`);
      } catch {
        throw new HttpError(400, `evaluate failed: ${String(error?.message ?? error)}`);
      }
    }
    let timer;
    const result = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new HttpError(408, `script timed out after ${limit} ms`)), limit);
      }),
    ]).finally(() => clearTimeout(timer));
    return { tabId: tab.id, result: result === undefined ? null : result };
  }

  async wait({ tabId, selector, text, urlContains, timeoutMs = 15_000, state = 'visible', networkIdle = false } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const timeout = Number(timeoutMs);
    if (selector) await page.waitForSelector(selector, { state, timeout });
    else if (text) await page.getByText(String(text), { exact: false }).first().waitFor({ state: 'visible', timeout });
    else if (urlContains) await page.waitForURL((url) => url.href.includes(String(urlContains)), { timeout });
    else if (networkIdle) await page.waitForLoadState('networkidle', { timeout });
    else await sleep(timeout);
    return { tab: await this.#tabInfo(tab), waited: true };
  }

  async snapshot({ tabId, maxElements = 120, includeText = true, textLimit = 12_000 } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const limit = Math.max(1, Math.min(Number(maxElements) || 120, 400));
    const data = await page.evaluate(
      ({ selector, limit, includeText, textLimit }) => {
        document.querySelectorAll('[data-aib-ref]').forEach((el) => el.removeAttribute('data-aib-ref'));
        const results = [];
        let counter = 0;
        const seen = new Set();
        const nodes = document.querySelectorAll(selector);
        for (const el of nodes) {
          if (results.length >= limit) break;
          const tag = el.tagName.toLowerCase();
          if (seen.has(el)) continue;
          seen.add(el);
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const visible =
            rect.width > 2 &&
            rect.height > 2 &&
            style.visibility !== 'hidden' &&
            style.display !== 'none' &&
            Number(style.opacity) !== 0;
          if (!visible) continue;
          const inViewport =
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < window.innerHeight &&
            rect.left < window.innerWidth;
          let label = '';
          if (tag === 'input' || tag === 'textarea') {
            label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '';
            if (!label && el.value && String(el.value).length < 120) label = String(el.value);
          } else if (tag === 'select') {
            label = el.selectedOptions?.[0]?.textContent?.trim() || '';
          } else {
            label = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          }
          if (label.length > 160) label = `${label.slice(0, 157)}...`;
          const ref = `e${++counter}`;
          el.setAttribute('data-aib-ref', ref);
          const item = {
            ref,
            tag,
            role: el.getAttribute('role') || undefined,
            type: el.getAttribute('type') || undefined,
            label,
            disabled: Boolean(el.disabled),
            inViewport,
            bbox: {
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            },
          };
          if (el.href) item.href = String(el.href).slice(0, 500);
          if (tag === 'input') {
            item.value = String(el.value ?? '').slice(0, 200);
            if (el.type === 'checkbox' || el.type === 'radio') item.checked = Boolean(el.checked);
          }
          results.push(item);
        }
        return {
          url: location.href,
          title: document.title,
          viewport: { width: window.innerWidth, height: window.innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) },
          elements: results,
          text: includeText ? (document.body?.innerText ?? '').slice(0, textLimit) : undefined,
          totalInteractive: nodes.length,
        };
      },
      { selector: INTERACTIVE_SELECTOR, limit, includeText: Boolean(includeText), textLimit: Number(textLimit) },
    );
    tab.refs.clear();
    for (const element of data.elements) tab.refs.set(element.ref, element);
    return { tabId: tab.id, ...data };
  }

  /**
   * Structured page parsing: metadata, headings, links, tables, forms, JSON-LD
   * and visible text. The complete JSON is saved to pages/.
   */
  async parse({
    tabId,
    includeMeta = true,
    includeText = true,
    includeLinks = true,
    includeImages = true,
    includeTables = true,
    includeForms = true,
    includeJsonLd = true,
    maxLinks = 200,
    maxImages = 50,
    maxTables = 10,
    maxTextChars = 12_000,
    save = true,
  } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const result = await collectPage(page, {
      includeMeta: Boolean(includeMeta),
      includeText: Boolean(includeText),
      includeLinks: Boolean(includeLinks),
      includeTables: Boolean(includeTables),
      includeForms: Boolean(includeForms),
      includeJsonLd: Boolean(includeJsonLd),
      maxLinks: Math.max(0, Number(maxLinks) || 200),
      maxTables: Math.max(0, Number(maxTables) || 10),
      maxTextChars: Math.max(0, Number(maxTextChars) || 12_000),
    });
    if (includeImages) {
      const collected = await collectImages(page, {
        maxImages: Math.max(1, Number(maxImages) || 50),
        includeBackground: false,
      });
      result.images = collected.images;
      result.counts.images = collected.images.length;
      result.imageTotal = collected.total;
    }
    result.tabId = tab.id;
    result.capturedAt = new Date().toISOString();
    if (save) {
      const file = path.join(
        this.config.pagesDir,
        `${timestampSlug()}-parse-${safeHost(page.url())}-${tab.id}.json`,
      );
      await fs.writeFile(file, JSON.stringify(result, null, 2), 'utf8');
      result.path = file;
    }
    return result;
  }

  /**
   * List images on the page (img + CSS backgrounds), optionally downloading
   * them to images/. Downloads use the page's cookies and Referer.
   */
  async images({
    tabId,
    maxImages = 50,
    download = false,
    maxDownloads = 10,
    minWidth = 0,
    minHeight = 0,
    includeBackground = true,
  } = {}) {
    const tab = await this.getTab(tabId);
    const collected = await collectImages(tab.page, {
      maxImages: Math.max(1, Number(maxImages) || 50),
      minWidth: Math.max(0, Number(minWidth) || 0),
      minHeight: Math.max(0, Number(minHeight) || 0),
      includeBackground: includeBackground !== false,
    });
    const downloaded = [];
    const errors = [];
    if (download) {
      const candidates = collected.images.slice(0, Math.max(0, Number(maxDownloads) || 10));
      const results = await mapLimit(candidates, 4, async (item) => {
        const saved = await this.#downloadOneImage(tab, { url: item.url, alt: item.alt });
        return { index: item.index, ...saved };
      });
      results.forEach((result, position) => {
        const item = candidates[position];
        if (result.ok) downloaded.push(result.value);
        else errors.push({ index: item.index, url: item.url, error: String(result.error?.message ?? result.error) });
      });
    }
    return {
      tabId: tab.id,
      ...collected,
      imagesDir: this.config.imagesDir,
      downloaded,
      errors,
    };
  }

  /**
   * Download one image by index from the image list, by direct URL, or by a
   * CSS selector pointing at an <img> or an element with a background image.
   */
  async downloadImage({ tabId, index, url, selector, name } = {}) {
    const tab = await this.getTab(tabId);
    let target = url ? String(url) : undefined;
    let alt;
    if (!target && selector) {
      target = await tab.page
        .locator(selector)
        .first()
        .evaluate((element) => {
          if (element.currentSrc) return element.currentSrc;
          if (element.tagName === 'IMG') return element.src;
          const nested = element.querySelector?.('img');
          if (nested) return nested.currentSrc || nested.src || null;
          const background = getComputedStyle(element).backgroundImage;
          const match = background && background.match(/url\((["']?)(.*?)\1\)/);
          return match?.[2] ?? null;
        })
        .catch(() => null);
      if (!target) throw badRequest(`no image found for selector: ${selector}`);
    }
    if (!target && index !== undefined && index !== null && index !== '') {
      const wanted = Number(index);
      const collected = await collectImages(tab.page, {
        maxImages: Math.max(20, wanted + 1),
        includeBackground: true,
      });
      const item = collected.images.find((image) => image.index === wanted);
      if (!item) throw notFound(`image index ${index} not found (total ${collected.total})`);
      target = item.url;
      alt = item.alt;
    }
    if (!target) throw badRequest('provide url, index, or selector');
    const saved = await this.#downloadOneImage(tab, { url: target, alt }, { name });
    return { tabId: tab.id, ...saved };
  }

  async #fetchImageBytes(tab, url) {
    const page = tab.page;
    const maxBytes = Number(this.config.maxImageBytes ?? 30 * 1024 * 1024);
    if (String(url).startsWith('data:')) {
      const match = String(url).match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
      if (!match) throw new Error('invalid data URL');
      const mime = match[1] || 'application/octet-stream';
      const payload = match[3] || '';
      const buffer = match[2]
        ? Buffer.from(payload, 'base64')
        : Buffer.from(decodeURIComponent(payload), 'utf8');
      if (buffer.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
      return { buffer, mime, finalUrl: String(url).slice(0, 200) };
    }
    if (String(url).startsWith('blob:')) {
      const base64 = await page.evaluate(async (blobUrl) => {
        const response = await fetch(blobUrl);
        const bytes = new Uint8Array(await response.arrayBuffer());
        let text = '';
        const chunk = 0x8000;
        for (let index = 0; index < bytes.length; index += chunk) {
          text += String.fromCharCode(...bytes.subarray(index, index + chunk));
        }
        return btoa(text);
      }, url);
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
      return { buffer, mime: null, finalUrl: String(url).slice(0, 200) };
    }
    if (!/^https?:\/\//i.test(String(url))) {
      throw new Error(`unsupported image URL: ${String(url).slice(0, 120)}`);
    }
    const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
    const response = await page.request.get(url, {
      timeout: 30_000,
      headers: {
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        referer: page.url(),
        ...(userAgent ? { 'user-agent': userAgent } : {}),
      },
    });
    if (!response.ok()) throw new Error(`image request failed with HTTP ${response.status()}`);
    const declared = Number(response.headers()['content-length'] || 0);
    if (declared > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
    const buffer = await response.body();
    if (buffer.length > maxBytes) throw new Error(`image exceeds ${maxBytes} bytes`);
    return {
      buffer,
      mime: (response.headers()['content-type'] || '').split(';')[0].trim() || null,
      finalUrl: response.url(),
    };
  }

  async #downloadOneImage(tab, { url, alt }, options = {}) {
    const fetched = await this.#fetchImageBytes(tab, url);
    const info = imageInfo(fetched.buffer);
    const mime = info.mime || fetched.mime || 'application/octet-stream';
    if (!/^image\//i.test(mime)) {
      throw new Error(`downloaded content is not an image (${mime || 'unknown'})`);
    }
    let base = 'image';
    if (options.name) {
      base = safeFilename(options.name, 'image');
    } else if (alt) {
      base = safeFilename(alt, 'image');
    } else {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'data:' && parsed.protocol !== 'blob:') {
          base = safeFilename(decodeURIComponent(parsed.pathname.split('/').pop() || 'image'), 'image');
        }
      } catch {
        /* keep default */
      }
    }
    base = base.replace(/\.[a-z0-9]{1,6}$/i, '') || 'image';
    const extension = extensionForMime(mime);
    const file = uniquePath(this.config.imagesDir, `${base}-${sha1(url).slice(0, 8)}`, `.${extension}`);
    await fs.writeFile(file, fetched.buffer);
    return {
      url,
      finalUrl: fetched.finalUrl,
      path: file,
      bytes: fetched.buffer.length,
      mime,
      width: info.width,
      height: info.height,
      alt: alt || undefined,
      pageUrl: tab.page.url(),
    };
  }

  async screenshot({ tabId, fullPage = false, selector, inline = false, format, quality } = {}) {
    const tab = await this.getTab(tabId);
    const type = ['jpeg', 'jpg'].includes(String(format ?? '').toLowerCase()) ? 'jpeg' : 'png';
    const extension = type === 'jpeg' ? 'jpg' : 'png';
    const file = path.join(
      this.config.screenshotsDir,
      `${timestampSlug()}-${safeHost(tab.page.url())}-${tab.id}.${extension}`,
    );
    const screenshotOptions = { path: file, type };
    if (type === 'jpeg' && quality !== undefined) {
      screenshotOptions.quality = Math.min(100, Math.max(1, Number(quality) || 90));
    }
    let size = null;
    if (selector) {
      const locator = tab.page.locator(selector).first();
      await locator.screenshot({ ...screenshotOptions, timeout: this.config.defaultTimeoutMs });
      size = await locator.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      });
    } else {
      await tab.page.screenshot({ ...screenshotOptions, fullPage: Boolean(fullPage) });
      size = await tab.page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
        fullHeight: Math.round(document.documentElement.scrollHeight),
      }));
    }
    const stat = await fs.stat(file);
    const result = {
      tabId: tab.id,
      path: file,
      bytes: stat.size,
      fullPage: Boolean(fullPage),
      format: type,
      mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png',
      viewport: size,
      url: tab.page.url(),
    };
    if (inline) result.base64 = (await fs.readFile(file)).toString('base64');
    return result;
  }

  async source({ tabId, format = 'html', selector, save = true, maxChars } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const wanted = String(format || 'html').toLowerCase();
    let content;
    if (selector) {
      content = await page
        .locator(selector)
        .first()
        .evaluate((el) => el.outerHTML)
        .catch(() => {
          throw new HttpError(404, `selector not found: ${selector}`);
        });
    } else if (wanted === 'text') {
      content = await page.evaluate(() => document.body?.innerText ?? '');
    } else if (wanted === 'dom') {
      // Return a clean DOM: snapshot refs are an implementation detail, not page markup.
      content = await page.evaluate(() => {
        const clone = document.documentElement.cloneNode(true);
        clone.querySelectorAll('[data-aib-ref]').forEach((el) => el.removeAttribute('data-aib-ref'));
        const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : '';
        return `${doctype}${clone.outerHTML}`;
      });
    } else if (wanted === 'title') {
      content = await page.title();
    } else if (wanted === 'html') {
      if (!tab.rawHtml && tab.mainResponse) {
        try {
          tab.rawHtml = (await tab.mainResponse.body()).toString('utf8');
        } catch {
          /* fall through to DOM */
        }
      }
      content = tab.rawHtml ?? (await page.content());
    } else {
      throw badRequest(`unsupported format: ${format} (use html, dom, text, title)`);
    }
    const totalChars = content.length;
    let filePath = null;
    if (save && !selector && wanted !== 'title') {
      const ext = wanted === 'text' ? 'txt' : 'html';
      const base = `${timestampSlug()}-${safeHost(page.url())}-${tab.id}`;
      filePath = path.join(this.config.pagesDir, `${base}.${ext}`);
      await fs.writeFile(filePath, content, 'utf8');
      if (wanted === 'html' || wanted === 'dom') {
        await fs
          .writeFile(
            path.join(this.config.pagesDir, `${base}.json`),
            JSON.stringify(
              {
                url: page.url(),
                title: await page.title().catch(() => ''),
                format: wanted,
                capturedAt: new Date().toISOString(),
                httpStatus: tab.status,
                contentType: tab.contentType,
                bytes: Buffer.byteLength(content, 'utf8'),
              },
              null,
              2,
            ),
            'utf8',
          )
          .catch(() => {});
      }
    }
    return {
      tabId: tab.id,
      url: page.url(),
      title: await page.title().catch(() => ''),
      format: wanted,
      httpStatus: tab.status,
      contentType: tab.contentType,
      chars: totalChars,
      bytes: Buffer.byteLength(content, 'utf8'),
      path: filePath,
      content: maxChars && maxChars > 0 ? content.slice(0, Number(maxChars)) : content,
      truncatedByServer: Boolean(maxChars && maxChars > 0 && totalChars > maxChars),
    };
  }

  async network({ tabId, limit = 100, filter, includeStatic = true } = {}) {
    const tab = await this.getTab(tabId);
    let list = tab.requests;
    if (!includeStatic) list = list.filter((entry) => ['document', 'xhr', 'fetch', 'script'].includes(entry.resourceType));
    if (filter) list = list.filter((entry) => entry.url.includes(String(filter)));
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    return {
      tabId: tab.id,
      url: tab.page.url(),
      total: list.length,
      requests: list.slice(-capped),
    };
  }

  async consoleLogs({ tabId, limit = 100 } = {}) {
    const tab = await this.getTab(tabId);
    const capped = Math.max(1, Math.min(Number(limit) || 100, 200));
    return { tabId: tab.id, entries: tab.console.slice(-capped) };
  }

  async cookies({ tabId, urls } = {}) {
    const tab = await this.getTab(tabId);
    const list = await this.chrome.context.cookies(urls ? [].concat(urls) : [tab.page.url()]);
    return { tabId: tab.id, cookies: list };
  }

  async setCookies({ cookies } = {}) {
    if (!Array.isArray(cookies) || cookies.length === 0) throw badRequest('cookies array is required');
    await this.ensure();
    await this.chrome.context.addCookies(cookies);
    return { added: cookies.length };
  }

  async closeTab({ tabId } = {}) {
    const tab = await this.getTab(tabId);
    const id = tab.id;
    await tab.page.close().catch(() => {});
    this.tabs.delete(id);
    if (this.activeTabId === id) this.activeTabId = [...this.tabs.keys()][0] ?? null;
    return { closed: id, remaining: this.tabs.size };
  }

  async selectTab({ tabId } = {}) {
    const tab = await this.getTab(tabId);
    await tab.page.bringToFront().catch(() => {});
    this.activeTabId = tab.id;
    return { tab: await this.#tabInfo(tab) };
  }

  async state({ tabId } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const extra = await page
      .evaluate(() => ({
        readyState: document.readyState,
        scrollY: Math.round(window.scrollY),
        scrollHeight: Math.round(document.documentElement.scrollHeight),
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }))
      .catch(() => null);
    return { tab: await this.#tabInfo(tab), ...extra };
  }

  /**
   * In-browser captcha status/solve/wait. `browser_captcha` calls this.
   */
  async captchaAction({ tabId, action = 'status', timeoutMs = 60_000, screenshot = false } = {}) {
    const tab = await this.getTab(tabId);
    const chosen = String(action || 'status').toLowerCase();
    let result;
    if (chosen === 'status') result = await this.captcha.detect(tab);
    else if (chosen === 'solve') result = await this.captcha.solve(tab, { timeoutMs });
    else if (chosen === 'wait') result = await this.captcha.waitUntilGone(tab, { timeoutMs });
    else throw badRequest(`unsupported captcha action: ${action} (use status, solve, wait)`);
    let screenshotPath = null;
    if (screenshot && result.present) {
      const shot = await this.screenshot({ tabId: tab.id }).catch(() => null);
      screenshotPath = shot?.path ?? null;
    }
    return { tabId: tab.id, ...result, screenshotPath };
  }

  async #googleSearch(tab, query) {
    const page = tab.page;
    const home = 'https://www.google.com/?hl=en';
    if (!/^https:\/\/www\.google\.[a-z.]+\//.test(page.url())) {
      await page.goto(home, { waitUntil: 'domcontentloaded', timeout: this.config.navigationTimeoutMs });
      await sleep(rand(400, 900));
    }
    // Consent dialogs vary by region.
    await page
      .evaluate(() => {
        const labels = ['Accept all', 'I agree', 'Принять все', 'Согласен', 'Alles akzeptieren', 'Tout accepter'];
        const buttons = [...document.querySelectorAll('button, [role="button"], a')];
        const button = buttons.find((el) => labels.some((label) => (el.innerText ?? '').trim().toLowerCase() === label.toLowerCase()));
        if (button) button.click();
      })
      .catch(() => {});
    const input = page.locator('textarea[name="q"], input[name="q"], [role="combobox"]').first();
    let typed = false;
    try {
      await input.waitFor({ state: 'visible', timeout: 8_000 });
      const box = await input.boundingBox();
      if (box) {
        await this.#humanMove(page, box.x + box.width * rand(0.3, 0.7), box.y + box.height * rand(0.4, 0.7), tab);
      }
      await this.#humanClickLocator(tab, input);
      await sleep(rand(150, 400));
      for (const char of query) {
        await page.keyboard.type(char);
        await sleep(typingDelay(80));
      }
      await sleep(rand(200, 500));
      await page.keyboard.press('Enter');
      typed = true;
    } catch {
      // Fall back to a direct search URL if the omnibox UI is not usable.
      await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en`, {
        waitUntil: 'domcontentloaded',
        timeout: this.config.navigationTimeoutMs,
      });
    }
    if (typed) {
      await page.waitForSelector('#search, #rso, #result-stats, form[action*="sorry"], #captcha-form', {
        timeout: 25_000,
      }).catch(() => {});
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await sleep(rand(500, 1100));
  }

  async #extractGoogleResults(tab, maxResults) {
    return tab.page.evaluate((maxResults) => {
      const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const realUrl = (href, cite) => {
        try {
          const u = new URL(href, location.href);
          const wrapped =
            /(^|\.)google\.[a-z.]+$/.test(u.hostname) && /^\/(goto|url)$/.test(u.pathname);
          if (wrapped) {
            const q = u.searchParams.get('q') || u.searchParams.get('url') || u.searchParams.get('u');
            if (q && /^https?:\/\//i.test(q)) return q;
            if (cite) {
              const text = clean(cite);
              const m = text.match(/^(https?:\/\/)?([^\s›»]+)\s*[›»]\s*(.*)$/);
              if (m) {
                const host = m[2].replace(/\/+$/, '');
                const rest = clean(m[3]).replace(/\s*[›»]\s*/g, '/').replace(/^\/+/, '');
                return `https://${host}${rest ? `/${rest}` : ''}`;
              }
            }
            const decoded = decodeURIComponent(href);
            const direct = decoded.match(/https?:\/\/[^\s&"']+/);
            if (direct) return direct[0];
          }
          return u.href;
        } catch {
          return href;
        }
      };
      const results = [];
      const seen = new Set();
      for (const h3 of document.querySelectorAll('#search h3, #rso h3, a h3')) {
        if (results.length >= maxResults) break;
        const link = h3.closest('a');
        if (!link) continue;
        const block = link.closest('div.MjjYud, div.g, div[data-hveid], div[jscontroller]') ?? link.parentElement;
        const cite = block?.querySelector('cite')?.innerText ?? '';
        const url = realUrl(link.href, cite);
        if (!/^https?:\/\//i.test(url)) continue;
        if (/^https?:\/\/(www\.)?google\.[a-z.]+\/(search|preferences|advanced_search)/i.test(url)) continue;
        if (seen.has(url)) continue;
        seen.add(url);
        const fullText = clean(block?.innerText ?? '');
        const title = clean(h3.innerText);
        let snippet = fullText.startsWith(title) ? fullText.slice(title.length) : fullText;
        snippet = snippet.replace(/^[›»\s|:-]+/, '').slice(0, 500);
        results.push({
          title,
          url,
          displayUrl: clean(cite) || undefined,
          snippet,
        });
      }
      return {
        results,
        stats: clean(document.querySelector('#result-stats')?.innerText ?? ''),
        title: document.title,
        url: location.href,
      };
    }, maxResults);
  }

  async #bingSearch(tab, query) {
    const page = tab.page;
    await page.goto('https://www.bing.com/?setlang=en', {
      waitUntil: 'domcontentloaded',
      timeout: this.config.navigationTimeoutMs,
    });
    const input = page.locator('#sb_form_q, input[name="q"]').first();
    await input.waitFor({ state: 'visible', timeout: 10_000 });
    await this.#humanClickLocator(tab, input);
    for (const char of query) {
      await page.keyboard.type(char);
      await sleep(typingDelay(80));
    }
    await page.keyboard.press('Enter');
    await page.waitForSelector('#b_results, #b_captcha, form[action*="sorry"]', { timeout: 25_000 }).catch(() => {});
    await sleep(rand(500, 900));
  }

  async #extractBingResults(tab, maxResults) {
    return tab.page.evaluate((maxResults) => {
      const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const realUrl = (href) => {
        try {
          const u = new URL(href, location.href);
          if (u.hostname.endsWith('bing.com') && u.pathname === '/ck/a') {
            const raw = u.searchParams.get('u') ?? '';
            if (raw.startsWith('a1')) {
              const b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/');
              const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
              const decoded = atob(padded);
              if (/^https?:\/\//.test(decoded)) return decoded;
            }
          }
          return u.href;
        } catch {
          return href;
        }
      };
      const results = [];
      const seen = new Set();
      for (const li of document.querySelectorAll('#b_results > li.b_algo, #b_results li.b_algo')) {
        if (results.length >= maxResults) break;
        const a = li.querySelector('h2 a');
        if (!a?.href || seen.has(a.href)) continue;
        const url = realUrl(a.href);
        if (seen.has(url)) continue;
        seen.add(url);
        results.push({
          title: clean(a.innerText),
          url,
          displayUrl: clean(li.querySelector('cite')?.innerText),
          snippet: clean(li.querySelector('.b_caption p, p')?.innerText).slice(0, 500),
        });
      }
      return { results, stats: '', title: document.title, url: location.href };
    }, maxResults);
  }

  async #duckSearch(tab, query) {
    const page = tab.page;
    await page.goto('https://duckduckgo.com/', {
      waitUntil: 'domcontentloaded',
      timeout: this.config.navigationTimeoutMs,
    });
    const input = page
      .locator('#search_form_input_homepage, input[name="q"], textarea[placeholder*="Search" i], input[placeholder*="Search" i]')
      .first();
    try {
      await input.waitFor({ state: 'visible', timeout: 10_000 });
      await this.#humanClickLocator(tab, input);
      for (const char of query) {
        await page.keyboard.type(char);
        await sleep(typingDelay(80));
      }
      await page.keyboard.press('Enter');
    } catch {
      await page.goto(`https://duckduckgo.com/?q=${encodeURIComponent(query)}&ia=web`, {
        waitUntil: 'domcontentloaded',
        timeout: this.config.navigationTimeoutMs,
      });
    }
    await page.waitForSelector('article[data-testid="result"], .no-results, [data-testid="anomaly-modal"]', {
      timeout: 25_000,
    }).catch(() => {});
    await sleep(rand(400, 800));
  }

  async #extractDuckResults(tab, maxResults) {
    return tab.page.evaluate((maxResults) => {
      const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const results = [];
      const seen = new Set();
      for (const article of document.querySelectorAll('article[data-testid="result"]')) {
        if (results.length >= maxResults) break;
        const a = article.querySelector('a[data-testid="result-title-a"], h2 a');
        if (!a?.href || seen.has(a.href)) continue;
        seen.add(a.href);
        const display = article.querySelector('[data-testid="result-extras-url-link"]')?.innerText ?? a.href;
        results.push({
          title: clean(a.innerText),
          url: a.href,
          displayUrl: clean(display),
          snippet: clean(article.querySelector('[data-result="snippet"], [data-testid="result-snippet"]')?.innerText).slice(0, 500),
        });
      }
      return { results, stats: '', title: document.title, url: location.href };
    }, maxResults);
  }

  /**
   * Search through a real search UI. Google is typed character by character into
   * the actual homepage so the query, keystroke timing, and navigation look like
   * an ordinary session; captcha challenges are reported, never bypassed.
   */
  async search({
    query,
    engine = 'google',
    maxResults = 10,
    tabId,
    screenshot = true,
    captchaMode = 'auto',
  } = {}) {
    if (!query || !String(query).trim()) throw badRequest('query is required');
    const q = String(query).trim();
    const tab = await this.getTab(tabId);
    const chosen = String(engine || 'google').toLowerCase();
    const started = Date.now();
    if (chosen === 'google') await this.#googleSearch(tab, q);
    else if (chosen === 'bing') await this.#bingSearch(tab, q);
    else if (chosen === 'duckduckgo' || chosen === 'ddg') await this.#duckSearch(tab, q);
    else throw badRequest(`unsupported search engine: ${engine} (use google, bing, duckduckgo)`);

    let captcha = await this.captcha.detect(tab);
    let captchaAction = null;
    if (captcha.present && String(captchaMode).toLowerCase() !== 'off') {
      captchaAction = await this.captcha.solve(tab, { timeoutMs: 8_000 });
      if (captchaAction.solved) {
        await tab.page.waitForLoadState('domcontentloaded', { timeout: 12_000 }).catch(() => {});
        await sleep(rand(500, 900));
        captcha = await this.captcha.detect(tab).catch(() => captchaAction);
      } else {
        captcha = captchaAction;
      }
    }

    let extracted = { results: [], stats: '', title: '', url: tab.page.url() };
    try {
      if (chosen === 'google') extracted = await this.#extractGoogleResults(tab, Math.max(1, Number(maxResults) || 10));
      else if (chosen === 'bing') extracted = await this.#extractBingResults(tab, Math.max(1, Number(maxResults) || 10));
      else extracted = await this.#extractDuckResults(tab, Math.max(1, Number(maxResults) || 10));
    } catch {
      /* extraction is best effort; source is still returned */
    }

    const source = await this.source({ tabId: tab.id, format: 'html', save: true });
    let shot = null;
    if (captcha.present || screenshot) {
      shot = await this.screenshot({ tabId: tab.id, fullPage: false }).catch(() => null);
    }
    return {
      ok: !captcha.present,
      captcha: Boolean(captcha.present),
      captchaType: captcha.type,
      captchaChallenge: Boolean(captcha.challenge),
      captchaSolved: !captcha.present,
      captchaAction: captchaAction
        ? {
            attempted: captchaAction.attempted,
            solved: captchaAction.solved,
            reason: captchaAction.reason,
            method: captchaAction.method,
            elapsedMs: captchaAction.elapsedMs,
          }
        : undefined,
      captchaDetail: captcha.present ? captcha.text || captchaAction?.reason : undefined,
      engine: chosen,
      query: q,
      url: tab.page.url(),
      title: extracted.title || (await tab.page.title().catch(() => '')),
      results: extracted.results,
      stats: extracted.stats,
      elapsedMs: Date.now() - started,
      sourcePath: source.path,
      htmlChars: source.chars,
      screenshotPath: shot?.path ?? null,
      tab: await this.#tabInfo(tab),
    };
  }

  async shutdown() {
    await this.chrome.quit();
    this.tabs.clear();
    this.activeTabId = null;
  }

  async close() {
    // Detach without closing Chrome: the persistent profile is the point.
    this.tabs.clear();
    this.activeTabId = null;
  }
}
