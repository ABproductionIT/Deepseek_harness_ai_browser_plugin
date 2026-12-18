import fs from 'node:fs/promises';
import path from 'node:path';
import { CaptchaManager } from './captcha.js';
import { extractContent } from './content.js';
import { extractPage } from './extract.js';
import { ChromeController } from './chrome.js';
import { HttpError, badRequest, notFound } from './errors.js';
import { HumanMouse } from './human.js';
import { extensionForMime, imageInfo } from './image-meta.js';
import { OcrService } from './ocr.js';
import { collectFrames, collectImages, collectPage } from './parser.js';
import { ProfileManager } from './profiles.js';
import { VisionService } from './vision.js';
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
    this.profiles = new ProfileManager(config);
    /** @type {Map<string, ChromeController>} */
    this.controllers = new Map();
    this.chrome = null;
    this.chrome = this.#controllerForProfile(this.profiles.current().name);
    this.ocrService = new OcrService(config);
    this.visionService = new VisionService(config);
    this.tabSessionsDir = path.join(config.dataDir, 'tab-sessions');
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
    this.agentInFlight = 0;
    this.lastAgentActivityAt = 0;
    this.panelCloseActive = false;
    this.panelCloseTimer = null;
    this.panelOpen = new Map();
    /** Global console tail shared by all tabs (labels include the tab id). */
    this.consoleLog = [];
    this.consoleSeq = 0;
    /** Recent tab closures, including manual closures from the live panel. */
    this.closedTabs = [];
    this.closedSeq = 0;
  }

  /** Mark a browser request made by the agent (not by the live panel). */
  markAgentActivity(delta = 1) {
    this.lastAgentActivityAt = Date.now();
    if (delta > 0) this.agentInFlight += delta;
    else this.agentInFlight = Math.max(0, this.agentInFlight + delta);
  }

  /** Whether the AI is currently driving the browser (or just finished). */
  isAgentActive() {
    return this.agentInFlight > 0 || Date.now() - this.lastAgentActivityAt < 6000;
  }

  #context() {
    return this.chrome.context;
  }

  /** Get (and lazily create) the Chrome controller for one profile. */
  #controllerForProfile(profileName) {
    const resolved = this.profiles.resolve(profileName, { create: true });
    if (this.chrome?.attached) {
      const active = this.profiles.current();
      if (resolved.name !== active.name) {
        throw badRequest(`browser is attached; profile "${resolved.name}" is not available`);
      }
      return this.chrome;
    }
    let controller = this.controllers.get(resolved.name);
    if (!controller) {
      const config = { ...this.config, profileDir: resolved.path };
      // Each named profile is its own Chrome process. Chrome chooses a free CDP
      // port and records it in DevToolsActivePort inside that profile. Do not
      // add a blank startup tab to named profiles; a worker opens only its tabs.
      if (resolved.name !== 'default') {
        config.cdpPort = 0;
        config.noStartupWindow = true;
      }
      controller = new ChromeController(config);
      this.controllers.set(resolved.name, controller);
    }
    return controller;
  }

  /**
   * Ensure one profile's Chrome is running and adopt its pages. Without a
   * profile name, use the selected default profile.
   */
  async ensure(profileName, { createTab = true } = {}) {
    const resolved = this.profiles.resolve(profileName, { create: true });
    const controller = this.#controllerForProfile(resolved.name);
    if (!controller.browser?.isConnected() || !controller.context) {
      await controller.ensure();
    }
    const context = controller.context;
    if (!context) throw new Error('Chrome context is unavailable');
    if (!this.contexts.has(context)) {
      this.contexts.set(context, resolved.name);
      context.on('page', (page) => {
        const tab = this.#adopt(page, resolved.name);
        // Clicking target=_blank in the live panel should show the new page.
        this.activeTabId = tab.id;
      });
    }
    for (const page of context.pages()) this.#adopt(page, resolved.name);
    if (createTab && this.tabs.size === 0) {
      const page = await context.newPage();
      this.#adopt(page, resolved.name);
    }
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      this.activeTabId = [...this.tabs.keys()][0] ?? null;
    }
    return context;
  }

  #adopt(page, profile = null) {
    const existing = this.pageTabs.get(page);
    if (existing) {
      if (profile && !existing.profile) existing.profile = profile;
      return existing;
    }
    const id = `t${++this.counter}`;
    const tab = {
      id,
      page,
      profile,
      context: page.context(),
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
      headers: null,
      bodyCount: 0,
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
      const responseHeaders = response.headers();
      if (entry) entry.responseHeaders = responseHeaders;
      if (this.config.captureNetworkBodies && ['xhr', 'fetch', 'document'].includes(response.request().resourceType())) {
        const contentType = String(responseHeaders['content-type'] ?? '');
        const textish = /json|text|xml|javascript|html|graphql/i.test(contentType);
        const declared = Number(responseHeaders['content-length'] || 0);
        if (
          textish &&
          declared <= this.config.maxNetworkBodyBytes &&
          entry &&
          tab.bodyCount < this.config.maxNetworkBodyEntries
        ) {
          tab.bodyCount += 1;
          response
            .body()
            .then((buffer) => {
              if (Buffer.byteLength(buffer) > this.config.maxNetworkBodyBytes) return;
              const text = buffer.toString('utf8');
              entry.body = text.slice(0, this.config.maxNetworkBodyChars);
              entry.bodyBytes = buffer.length;
              entry.bodyTruncated = text.length > this.config.maxNetworkBodyChars;
            })
            .catch(() => {});
        }
      }
      if (response.request().resourceType() === 'document' && response.frame() === page.mainFrame()) {
        tab.mainResponse = response;
        tab.status = response.status();
        tab.headers = responseHeaders;
        tab.contentType = responseHeaders['content-type'] ?? null;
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

    const pushConsole = (type, text) => {
      const entry = {
        at: new Date().toISOString(),
        type,
        source: 'console',
        text: String(text ?? '').slice(0, 4000),
      };
      if (tab.console.length >= 200) tab.console.shift();
      tab.console.push(entry);
      this.consoleLog.push({
        ...entry,
        seq: ++this.consoleSeq,
        tabId: tab.id,
        tabTitle: tab.title || '',
        tabUrl: page.url(),
      });
      if (this.consoleLog.length > 500) this.consoleLog.shift();
    };

    page.on('console', (message) => pushConsole(message.type(), message.text()));
    page.on('pageerror', (error) => pushConsole('pageerror', error?.stack ?? error?.message ?? error));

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
      if (this.tabs.get(tab.id) !== tab) return;
      let browserConnected = false;
      try {
        browserConnected = Boolean(tab.context?.browser()?.isConnected());
      } catch {
        /* the browser may be gone */
      }
      this.#recordTabClose(tab, tab.closeReason || (browserConnected ? 'user' : 'browser'));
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
      profile: tab.profile ?? null,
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

  async getTab(tabId, { activate = true } = {}) {
    let id = tabId || this.activeTabId;
    let tab = id ? this.tabs.get(id) : null;
    if (!tab) {
      const closed = tabId ? this.#closedEntry(tabId) : null;
      if (closed) {
        throw new HttpError(
          410,
          `tab ${closed.tabId} was closed by ${this.#closedByText(closed.closedBy)} at ${closed.at}`,
        );
      }
      await this.ensure();
      id = tabId || this.activeTabId;
      tab = id ? this.tabs.get(id) : null;
    }
    if (!tab) throw notFound(`unknown tab: ${tabId ?? '(none)'}`);
    if (tab.page.isClosed()) {
      this.tabs.delete(tab.id);
      throw new HttpError(410, `tab ${tab.id} is closed`);
    }
    if (tabId && activate) this.activeTabId = tab.id;
    return tab;
  }

  async tabsList() {
    const tabs = [];
    for (const tab of this.tabs.values()) {
      if (!tab.page.isClosed()) tabs.push(await this.#tabInfo(tab));
    }
    return tabs;
  }

  async open({ url, newTab = false, profile } = {}) {
    const resolved = this.profiles.resolve(profile, { create: true });
    const context = await this.ensure(resolved.name, { createTab: !newTab });
    const controller = this.#controllerForProfile(resolved.name);
    const activeTab = this.activeTabId ? this.tabs.get(this.activeTabId) : null;
    const sameProfile = activeTab && activeTab.profile === resolved.name;
    let tab;
    if (newTab || !activeTab || !sameProfile) {
      const page = await context.newPage();
      tab = this.#adopt(page, resolved.name);
    } else {
      tab = await this.getTab();
    }
    this.activeTabId = tab.id;
    if (url) await this.navigate({ url, tabId: tab.id });
    else await this.#settle(tab);
    return {
      tab: await this.#tabInfo(tab),
      chrome: await controller.status(),
      liveUrl: `http://127.0.0.1:${this.config.port}/live`,
    };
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
      httpStatus: response?.status() ?? tab.status,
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

  async click({ tabId, ref, selector, text, x, y, button = 'left', clickCount = 1, timeout, direct = false, fast = false } = {}) {
    const tab = await this.getTab(tabId);
    const page = tab.page;
    const beforeUrl = page.url();
    const limit = Number(timeout ?? this.config.defaultTimeoutMs);
    let expectNavigation = false;
    if (x != null && y != null) {
      if (direct) await page.mouse.click(Number(x), Number(y), { button, clickCount });
      else await tab.humanMouse.clickPoint(Number(x), Number(y), { button, clickCount });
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
    if (fast) {
      await sleep(rand(20, 60));
      tab.lastActionAt = Date.now();
      tab.url = page.url();
      return { tab: await this.#tabInfo(tab), navigated: false, url: tab.url, clicked: true, fast: true };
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

  /**
   * Raw keyboard events for the live panel: type into whatever is focused in
   * the page, or press a single key (Enter, Tab, Backspace, arrows, ...).
   */
  async keyboard({ tabId, text, key, delayMs = 0 } = {}) {
    if (!text && !key) throw badRequest('text or key is required');
    const tab = await this.getTab(tabId);
    const beforeUrl = tab.page.url();
    if (text) {
      const value = String(text);
      const delay = Math.min(500, Math.max(0, Number(delayMs) || 0));
      // ASCII gets real key events (keydown/keypress/input); non-ASCII uses
      // insertText so Cyrillic/Armenian typing works in inputs and contenteditable.
      if (/^[\x20-\x7E]+$/.test(value)) await tab.page.keyboard.type(value, { delay });
      else await tab.page.keyboard.insertText(value);
    }
    if (key) await tab.page.keyboard.press(String(key));
    // Direct typing is interactive: no 300-800 ms post-action pause per key.
    let navigated = false;
    if (key && /^(Enter|NumpadEnter)$/i.test(String(key))) {
      await sleep(rand(160, 300));
      await tab.page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
      navigated = beforeUrl !== tab.page.url();
    }
    tab.lastActionAt = Date.now();
    tab.url = tab.page.url();
    return { tab: await this.#tabInfo(tab), navigated, url: tab.url };
  }

  /** Move the real mouse (hover state) and report the CSS cursor under it. */
  async hover({ tabId, x, y, keepActive = false } = {}) {
    const tab = await this.getTab(tabId, { activate: !keepActive });
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw badRequest('x and y are required');
    await tab.page.mouse.move(px, py);
    const cursor = await tab.page
      .evaluate(
        ({ x, y }) => {
          let element = document.elementFromPoint(x, y);
          while (element) {
            const value = getComputedStyle(element).cursor;
            if (value && value !== 'auto') return value;
            element = element.parentElement;
          }
          return 'default';
        },
        { x: px, y: py },
      )
      .catch(() => 'default');
    tab.lastActionAt = Date.now();
    tab.url = tab.page.url();
    return { cursor };
  }

  async scroll({ tabId, dy = 600, dx = 0, smooth = false, fast = false, keepActive = false } = {}) {
    const tab = await this.getTab(tabId, { activate: !keepActive });
    const page = tab.page;
    if (fast) {
      await page.mouse.wheel(Number(dx), Number(dy));
      tab.lastActionAt = Date.now();
      return { tab: await this.#tabInfo(tab), scroll: { x: 0, y: 0 }, fast: true };
    }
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
    directory,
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
        const saved = await this.#downloadOneImage(tab, { url: item.url, alt: item.alt }, { directory });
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
      imagesDir: directory ? path.resolve(String(directory)) : this.config.imagesDir,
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
    const targetDir = options.directory ? path.resolve(String(options.directory)) : this.config.imagesDir;
    await fs.mkdir(targetDir, { recursive: true });
    const file = uniquePath(targetDir, `${base}-${sha1(url).slice(0, 8)}`, `.${extension}`);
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

  async #annotatePage(tab, { fullPage = false, scopeSelector, maxMarks = 60 } = {}) {
    return tab.page.evaluate(
      (opts) => {
        document.getElementById('__aib_marks_root')?.remove();
        const boxFor = (rect) => ({
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
        const labelFor = (element) => {
          const tag = element.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea') {
            return (
              element.getAttribute('aria-label') ||
              element.getAttribute('placeholder') ||
              element.getAttribute('name') ||
              String(element.value ?? '')
            );
          }
          if (tag === 'select') return element.selectedOptions?.[0]?.textContent || '';
          return element.innerText || element.textContent || '';
        };
        const roots = opts.scopeSelector
          ? [...document.querySelectorAll(opts.scopeSelector)]
          : [document];
        const nodes = [];
        const seen = new Set();
        for (const root of roots) {
          for (const element of root.querySelectorAll(opts.selector)) {
            if (seen.has(element)) continue;
            seen.add(element);
            nodes.push(element);
          }
        }
        document.querySelectorAll('[data-aib-ref]').forEach((el) => el.removeAttribute('data-aib-ref'));
        const overlay = document.createElement('div');
        overlay.id = '__aib_marks_root';
        Object.assign(overlay.style, {
          position: opts.fullPage ? 'absolute' : 'fixed',
          left: '0',
          top: '0',
          width: opts.fullPage ? `${document.documentElement.scrollWidth}px` : '0',
          height: opts.fullPage ? `${document.documentElement.scrollHeight}px` : '0',
          pointerEvents: 'none',
          zIndex: '2147483647',
        });
        const marks = [];
        let counter = 0;
        for (const element of nodes) {
          if (marks.length >= opts.maxMarks) break;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (
            rect.width < 2 ||
            rect.height < 2 ||
            style.visibility === 'hidden' ||
            style.display === 'none' ||
            Number(style.opacity) === 0
          ) {
            continue;
          }
          const inViewport =
            rect.bottom > 0 &&
            rect.right > 0 &&
            rect.top < innerHeight &&
            rect.left < innerWidth;
          if (!opts.fullPage && !inViewport) continue;
          const label = String(labelFor(element)).replace(/\s+/g, ' ').trim().slice(0, 120);
          const ref = `e${++counter}`;
          element.setAttribute('data-aib-ref', ref);
          const x = opts.fullPage ? rect.left + scrollX : rect.left;
          const y = opts.fullPage ? rect.top + scrollY : rect.top;
          const box = document.createElement('div');
          Object.assign(box.style, {
            position: opts.fullPage ? 'absolute' : 'fixed',
            left: `${x}px`,
            top: `${y}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            border: '2px solid #ff2d2d',
            background: 'rgba(255, 45, 45, 0.08)',
            boxSizing: 'border-box',
            pointerEvents: 'none',
          });
          const badge = document.createElement('span');
          badge.textContent = String(counter);
          Object.assign(badge.style, {
            position: 'absolute',
            left: '-2px',
            top: '-18px',
            background: '#d50000',
            color: '#fff',
            font: 'bold 11px/16px ui-monospace, monospace',
            padding: '1px 4px',
            borderRadius: '3px',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          });
          box.appendChild(badge);
          overlay.appendChild(box);
          marks.push({
            mark: counter,
            ref,
            tag: element.tagName.toLowerCase(),
            label,
            bbox: boxFor({ x, y, width: rect.width, height: rect.height }),
            inViewport,
          });
        }
        document.documentElement.appendChild(overlay);
        return { marks, count: marks.length, fullPage: opts.fullPage };
      },
      {
        selector: INTERACTIVE_SELECTOR,
        scopeSelector: scopeSelector || null,
        fullPage: Boolean(fullPage),
        maxMarks: Math.min(300, Math.max(1, Number(maxMarks) || 60)),
      },
    );
  }

  async #removeAnnotations(tab) {
    await tab.page
      .evaluate(() => {
        document.getElementById('__aib_marks_root')?.remove();
      })
      .catch(() => {});
  }

  async screenshot({
    tabId,
    fullPage = false,
    selector,
    inline = false,
    format,
    quality,
    annotate = false,
    maxMarks = 60,
    save = true,
    keepActive = false,
  } = {}) {
    const tab = await this.getTab(tabId, { activate: !keepActive });
    const type = ['jpeg', 'jpg'].includes(String(format ?? '').toLowerCase()) ? 'jpeg' : 'png';
    const extension = type === 'jpeg' ? 'jpg' : 'png';
    const file = path.join(
      this.config.screenshotsDir,
      `${timestampSlug()}-${safeHost(tab.page.url())}-${tab.id}.${extension}`,
    );
    const screenshotOptions = { type };
    if (save) screenshotOptions.path = file;
    if (type === 'jpeg' && quality !== undefined) {
      screenshotOptions.quality = Math.min(100, Math.max(1, Number(quality) || 90));
    }
    let size = null;
    let annotation = null;
    let buffer = null;
    try {
      if (selector) {
        const locator = tab.page.locator(selector).first();
        await locator.scrollIntoViewIfNeeded().catch(() => {});
        if (annotate) {
          annotation = await this.#annotatePage(tab, {
            fullPage: false,
            scopeSelector: selector,
            maxMarks,
          });
        }
        buffer = await locator.screenshot({ ...screenshotOptions, timeout: this.config.defaultTimeoutMs });
        size = await locator.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height) };
        });
      } else {
        if (annotate) {
          annotation = await this.#annotatePage(tab, { fullPage: Boolean(fullPage), maxMarks });
        }
        buffer = await tab.page.screenshot({ ...screenshotOptions, fullPage: Boolean(fullPage) });
        size = await tab.page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight,
          fullHeight: Math.round(document.documentElement.scrollHeight),
        }));
      }
    } finally {
      if (annotation) await this.#removeAnnotations(tab);
    }
    const stat = save ? await fs.stat(file) : null;
    const result = {
      tabId: tab.id,
      path: save ? file : null,
      bytes: stat ? stat.size : buffer?.length ?? 0,
      fullPage: Boolean(fullPage),
      format: type,
      mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png',
      viewport: size,
      url: tab.page.url(),
      annotated: Boolean(annotation),
      ...(annotation ? { annotations: annotation.marks, annotationCount: annotation.count } : {}),
    };
    if (inline) {
      result.base64 = (save ? await fs.readFile(file) : buffer).toString('base64');
    }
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

  async network({ tabId, limit = 100, filter, includeStatic = true, includeBodies = true } = {}) {
    const tab = await this.getTab(tabId);
    let list = tab.requests;
    if (!includeStatic) list = list.filter((entry) => ['document', 'xhr', 'fetch', 'script'].includes(entry.resourceType));
    if (filter) list = list.filter((entry) => entry.url.includes(String(filter)));
    const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
    const requests = list.slice(-capped).map((entry) => {
      const { body, responseHeaders, ...rest } = entry;
      return {
        ...rest,
        ...(includeBodies && body !== undefined ? { body } : {}),
        ...(responseHeaders ? { responseHeaders } : {}),
      };
    });
    return {
      tabId: tab.id,
      url: tab.page.url(),
      total: list.length,
      requests,
    };
  }

  /** Write an agent-authored log line. It is stored with the tab's logs and
   * appears in the panel log tail, labeled with the tab number. */
  async log({ tabId, message, level = 'info', data } = {}) {
    if (message === undefined || message === null || String(message).trim() === '') {
      throw badRequest('message is required');
    }
    const tab = await this.getTab(tabId, { activate: false });
    const allowed = new Set(['info', 'success', 'warning', 'error', 'action']);
    let chosen = String(level || 'info').toLowerCase();
    if (chosen === 'warn') chosen = 'warning';
    if (!allowed.has(chosen)) chosen = 'info';
    const entry = {
      at: new Date().toISOString(),
      type: chosen,
      source: 'agent',
      level: chosen,
      text: String(message).slice(0, 4000),
      ...(data !== undefined ? { data } : {}),
    };
    if (tab.console.length >= 200) tab.console.shift();
    tab.console.push(entry);
    const record = {
      ...entry,
      seq: ++this.consoleSeq,
      tabId: tab.id,
      tabTitle: tab.title || '',
      tabUrl: tab.page.url(),
    };
    this.consoleLog.push(record);
    if (this.consoleLog.length > 500) this.consoleLog.shift();
    return { ok: true, tabId: tab.id, seq: record.seq, entry: record };
  }

  async consoleLogs({ tabId, limit = 100, all = false } = {}) {
    if (all) {
      const capped = Math.max(1, Math.min(Number(limit) || 500, 500));
      return { all: true, total: this.consoleLog.length, entries: this.consoleLog.slice(-capped) };
    }
    const tab = await this.getTab(tabId);
    const capped = Math.max(1, Math.min(Number(limit) || 100, 200));
    return { tabId: tab.id, entries: tab.console.slice(-capped) };
  }

  async cookies({ tabId, urls } = {}) {
    const tab = await this.getTab(tabId);
    const list = await tab.page.context().cookies(urls ? [].concat(urls) : [tab.page.url()]);
    return { tabId: tab.id, profile: tab.profile, cookies: list };
  }

  async setCookies({ cookies, tabId, profile } = {}) {
    if (!Array.isArray(cookies) || cookies.length === 0) throw badRequest('cookies array is required');
    const context = tabId
      ? (await this.getTab(tabId)).page.context()
      : await this.ensure(profile);
    await context.addCookies(cookies);
    return { added: cookies.length };
  }

  async closeTab({ tabId, reason = 'agent' } = {}) {
    const tab = await this.getTab(tabId);
    const id = tab.id;
    tab.closeReason = reason;
    await tab.page.close().catch(() => {});
    if (this.tabs.get(id) === tab) {
      this.#recordTabClose(tab, reason);
      this.tabs.delete(id);
      if (this.activeTabId === id) this.activeTabId = [...this.tabs.keys()][0] ?? null;
    }
    return { closed: id, remaining: this.tabs.size, closedBy: reason };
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

  #resetTabs() {
    this.tabs.clear();
    this.activeTabId = null;
    this.pageTabs = new WeakMap();
    this.contexts = new WeakMap();
  }

  #closedEntry(tabId) {
    for (let index = this.closedTabs.length - 1; index >= 0; index -= 1) {
      if (this.closedTabs[index].tabId === tabId) return this.closedTabs[index];
    }
    return null;
  }

  #closedByText(closedBy) {
    if (closedBy === 'user') return 'the user (manual close)';
    if (closedBy === 'agent') return 'the agent';
    if (closedBy === 'batch') return 'a batch job';
    if (closedBy === 'session') return 'a session restore';
    if (closedBy === 'browser') return 'browser shutdown';
    return 'the browser';
  }

  #recordTabClose(tab, closedBy) {
    let url = tab.url || '';
    try {
      url = tab.page.url() || url;
    } catch {
      /* the page is already closed */
    }
    const record = {
      seq: ++this.closedSeq,
      tabId: tab.id,
      url,
      title: tab.title || '',
      profile: tab.profile ?? null,
      at: new Date().toISOString(),
      closedBy,
    };
    this.closedTabs.push(record);
    if (this.closedTabs.length > 100) this.closedTabs.shift();
    return record;
  }

  #markTabsClosing(closedBy) {
    for (const tab of this.tabs.values()) {
      if (!tab.closeReason) tab.closeReason = closedBy;
    }
  }

  /** Recent tab closures for the agent. `by=user` returns manual closures only. */
  async closedList({ limit = 20, since = 0, by } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    const sinceSeq = Number(since) || 0;
    let entries = this.closedTabs;
    if (sinceSeq > 0) entries = entries.filter((entry) => entry.seq > sinceSeq);
    if (by) entries = entries.filter((entry) => entry.closedBy === String(by));
    return {
      total: this.closedTabs.length,
      lastSeq: this.closedSeq,
      entries: entries.slice(-cap),
    };
  }

  #allControllers() {
    return new Set([this.chrome, ...this.controllers.values()].filter(Boolean));
  }

  async #quitAllControllers() {
    this.#markTabsClosing('browser');
    for (const controller of this.#allControllers()) {
      await controller.quit().catch(() => {});
    }
  }

  /** Status for one profile without launching Chrome. */
  async profileStatus(profileName) {
    const resolved = this.profiles.resolve(profileName, { create: false });
    const controller = this.controllers.get(resolved.name);
    return controller ? controller.status() : null;
  }

  #sessionName(name) {
    const value = safeFilename(String(name ?? ''), '');
    if (!value || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
      throw badRequest('session name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
    }
    return value;
  }

  /**
   * Attach to any already-running Chrome/Chromium DevTools endpoint, or detach
   * without closing the foreign browser. No account or provider is assumed.
   */
  async attach({ action = 'attach', cdpUrl, host = '127.0.0.1', port } = {}) {
    const chosen = String(action || 'attach').toLowerCase();
    if (chosen === 'status') {
      return { chrome: await this.chrome.status(), profile: this.profiles.current() };
    }
    if (chosen === 'detach') {
      await this.chrome.detach();
      this.#resetTabs();
      return { attached: false, chrome: await this.chrome.status(), profile: this.profiles.current() };
    }
    if (chosen !== 'attach') throw badRequest(`unsupported attach action: ${action}`);
    const target = cdpUrl || (port ? `http://${host}:${port}` : '');
    if (!target) throw badRequest('cdpUrl or port is required to attach');
    if (this.chrome.attached) await this.chrome.detach();
    else await this.#quitAllControllers();
    this.#resetTabs();
    await this.chrome.attach(target);
    await this.ensure();
    return {
      attached: true,
      chrome: await this.chrome.status(),
      tabs: await this.tabsList(),
      profile: this.profiles.current(),
    };
  }

  /** Generic Chrome profile management (user-data-dir, not account-specific). */
  async profilesAction({ action = 'list', name, sourceDir, force = false } = {}) {
    const chosen = String(action || 'list').toLowerCase();
    if (chosen === 'list') {
      return { ...this.profiles.list(), chrome: await this.chrome.status() };
    }
    if (chosen === 'current') {
      return { current: this.profiles.current(), chrome: await this.chrome.status() };
    }
    if (chosen === 'create') {
      const created = this.profiles.create(name);
      return { created, current: this.profiles.current() };
    }
    if (chosen === 'import') {
      const imported = await this.profiles.import(sourceDir, name, { force: Boolean(force) });
      return { imported, current: this.profiles.current() };
    }
    if (chosen === 'use') {
      const valid = name === 'default' ? 'default' : this.profiles.validateName(name);
      if (this.chrome.attached) {
        await this.chrome.detach();
        this.#resetTabs();
      }
      const current = this.profiles.use(valid);
      this.chrome = this.#controllerForProfile(current.name);
      return {
        current,
        chrome: await this.chrome.status(),
        next: 'call browser_open to open a tab with this profile; existing tabs keep their profiles',
      };
    }
    if (chosen === 'remove') {
      const valid = name === 'default' ? 'default' : this.profiles.validateName(name);
      const controller = this.controllers.get(valid);
      if (controller) {
        const status = await controller.status().catch(() => null);
        if (status?.running || status?.connected) {
          throw new Error(`cannot remove a running profile: ${valid}`);
        }
      }
      const removed = await this.profiles.remove(name);
      if (controller) this.controllers.delete(valid);
      return { removed, current: this.profiles.current() };
    }
    throw badRequest(`unsupported profile action: ${action} (use list, current, create, use, import, remove)`);
  }

  /** Save/restore the open tab set. Cookies and logins live in the profile. */
  async sessionsAction({ action = 'list', name, replace = false } = {}) {
    const chosen = String(action || 'list').toLowerCase();
    if (chosen === 'save') {
      const sessionName = this.#sessionName(name);
      const tabs = await this.tabsList();
      await fs.mkdir(this.tabSessionsDir, { recursive: true });
      const file = path.join(this.tabSessionsDir, `${sessionName}.json`);
      const payload = {
        name: sessionName,
        savedAt: new Date().toISOString(),
        profile: this.profiles.current(),
        mode: this.chrome.attached ? 'attached' : 'managed',
        activeIndex: Math.max(0, tabs.findIndex((tab) => tab.active)),
        tabs: tabs.map((tab) => ({ url: tab.url, title: tab.title, profile: tab.profile })),
      };
      await fs.writeFile(file, JSON.stringify(payload, null, 2));
      return { saved: payload, path: file };
    }
    if (chosen === 'list') {
      let files = [];
      try {
        files = (await fs.readdir(this.tabSessionsDir)).filter((file) => file.endsWith('.json'));
      } catch {
        /* no directory yet */
      }
      const sessions = [];
      for (const file of files) {
        try {
          const data = JSON.parse(await fs.readFile(path.join(this.tabSessionsDir, file), 'utf8'));
          sessions.push({
            name: data.name,
            savedAt: data.savedAt,
            tabs: data.tabs?.length ?? 0,
            activeUrl: data.tabs?.[data.activeIndex]?.url,
            profile: data.profile?.name,
            mode: data.mode,
          });
        } catch {
          /* ignore malformed */
        }
      }
      sessions.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
      return { sessions };
    }
    if (chosen === 'delete') {
      const sessionName = this.#sessionName(name);
      await fs.rm(path.join(this.tabSessionsDir, `${sessionName}.json`), { force: true });
      return { deleted: sessionName };
    }
    if (chosen === 'restore') {
      const sessionName = this.#sessionName(name);
      const file = path.join(this.tabSessionsDir, `${sessionName}.json`);
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      const fallbackProfile = data.profile?.name;
      const oldIds = [...this.tabs.keys()];
      const restored = [];
      for (const tab of data.tabs ?? []) {
        try {
          const opened = await this.open({
            url: tab.url,
            newTab: true,
            profile: tab.profile ?? fallbackProfile,
          });
          restored.push(opened.tab.id);
        } catch (error) {
          restored.push({ url: tab.url, error: String(error?.message ?? error) });
        }
      }
      if (replace) {
        for (const id of oldIds) {
          if (!restored.includes(id)) await this.closeTab({ tabId: id, reason: 'session' }).catch(() => {});
        }
      }
      const activeId = restored[Math.min(data.activeIndex ?? 0, restored.length - 1)];
      if (typeof activeId === 'string' && this.tabs.has(activeId)) await this.selectTab({ tabId: activeId });
      return { restored: data.name, tabs: await this.tabsList(), replaced: Boolean(replace) };
    }
    throw badRequest(`unsupported session action: ${action} (use save, list, restore, delete)`);
  }

  /** OCR the current page/element or an arbitrary local image. */
  async ocr({ tabId, selector, fullPage = false, imagePath, lang, psm } = {}) {
    let imageFile = null;
    let tab = null;
    let screenshotPath = null;
    let buffer;
    if (imagePath) {
      imageFile = path.resolve(String(imagePath));
      buffer = await fs.readFile(imageFile);
    } else {
      tab = await this.getTab(tabId);
      const shot = await this.screenshot({ tabId: tab.id, selector, fullPage: Boolean(fullPage) });
      screenshotPath = shot.path;
      imageFile = shot.path;
      buffer = await fs.readFile(shot.path);
    }
    const recognized = await this.ocrService.recognize(buffer, { lang, psm });
    return {
      tabId: tab?.id,
      imagePath: imageFile,
      screenshotPath,
      bytes: buffer.length,
      ...recognized,
    };
  }

  async #uniqueDirectory(base) {
    let candidate = base;
    let index = 2;
    while (true) {
      try {
        await fs.access(candidate);
        candidate = `${base}-${index++}`;
      } catch {
        return candidate;
      }
    }
  }

  /**
   * Comprehensive page scrape: raw HTML, DOM, text, readability Markdown,
   * structured parse, frames, shadow roots, images, network bodies, cookies,
   * headers and screenshot into one directory with a manifest.
   */
  async scrape({
    tabId,
    url,
    newTab = false,
    scrollToLoad = false,
    maxScrolls = 10,
    scrollDelayMs = 350,
    waitForSelector,
    waitMs = 0,
    includeHtml = true,
    includeDom = true,
    includeText = true,
    includeMarkdown = true,
    includeParse = true,
    includeImages = true,
    includeFrames = true,
    includeNetwork = true,
    includeNetworkBodies = true,
    includeCookies = true,
    includeScreenshot = true,
    fullPage = false,
    annotate = false,
    downloadImages = false,
    maxImages = 100,
    maxNetwork = 200,
    save = true,
    directory,
    inline = false,
  } = {}) {
    let tab;
    if (url) {
      const opened = await this.open({ url, newTab: Boolean(newTab) });
      tab = await this.getTab(opened.tab.id);
    } else {
      tab = await this.getTab(tabId);
    }
    if (waitForSelector) {
      await tab.page.waitForSelector(waitForSelector, { timeout: this.config.defaultTimeoutMs }).catch(() => {});
    }
    if (scrollToLoad) {
      for (let i = 0; i < Math.max(1, Number(maxScrolls) || 10); i++) {
        const before = await tab.page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
        await tab.page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)).catch(() => {});
        await sleep(Math.max(0, Number(scrollDelayMs) || 0));
        await tab.page.waitForLoadState('networkidle', { timeout: 1_500 }).catch(() => {});
        const after = await tab.page.evaluate(() => document.documentElement.scrollHeight).catch(() => before);
        if (after <= before && i > 0) break;
      }
      await tab.page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
      await sleep(200);
    }
    if (waitMs) await sleep(Math.min(60_000, Math.max(0, Number(waitMs) || 0)));

    const targetUrl = tab.page.url();
    const baseDir = directory
      ? path.isAbsolute(String(directory))
        ? path.resolve(String(directory))
        : path.resolve(this.config.scrapesDir, String(directory))
      : path.resolve(this.config.scrapesDir, `${timestampSlug()}-${safeHost(targetUrl)}`);
    const outDir = save ? await this.#uniqueDirectory(baseDir) : null;
    if (save && outDir) await fs.mkdir(outDir, { recursive: true });
    const warnings = [];
    const attempt = async (label, fn, fallback = null) => {
      try {
        return await fn();
      } catch (error) {
        warnings.push({ part: label, error: String(error?.message ?? error) });
        return fallback;
      }
    };
    const html = includeHtml || !save ? await attempt('html', () => this.source({ tabId: tab.id, format: 'html', save: false })) : null;
    const dom = includeDom || includeMarkdown ? await attempt('dom', () => this.source({ tabId: tab.id, format: 'dom', save: false })) : null;
    const text = includeText ? await attempt('text', () => this.source({ tabId: tab.id, format: 'text', save: false })) : null;
    const content =
      includeMarkdown
        ? extractContent(dom?.content ?? text?.content ?? '', targetUrl)
        : null;
    const parsed = includeParse
      ? await attempt('parse', () => this.parse({
          tabId: tab.id,
          includeMeta: true,
          includeText: true,
          includeLinks: true,
          includeImages: false,
          includeTables: true,
          includeForms: true,
          includeJsonLd: true,
          maxImages,
          save: false,
        }))
      : null;
    const frames = includeFrames ? await attempt('frames', () => collectFrames(tab.page, { maxTextChars: 4_000 })) : null;
    let images = null;
    let imageDirectory = null;
    if (includeImages || downloadImages) {
      imageDirectory = save && outDir ? path.join(outDir, 'images') : undefined;
      images = await attempt('images', () =>
        this.images({
          tabId: tab.id,
          maxImages,
          download: Boolean(downloadImages),
          includeBackground: true,
          directory: imageDirectory,
        }),
      );
    }
    if (includeNetwork) await sleep(200);
    const network = includeNetwork
      ? await attempt('network', () =>
          this.network({ tabId: tab.id, limit: maxNetwork, includeBodies: includeNetworkBodies }),
        )
      : null;
    const cookies = includeCookies ? await attempt('cookies', () => this.cookies({ tabId: tab.id })) : null;
    const shot = includeScreenshot
      ? await attempt('screenshot', () =>
          this.screenshot({ tabId: tab.id, fullPage: Boolean(fullPage), annotate: Boolean(annotate) }),
        )
      : null;

    const files = {};
    const writeFile = async (name, value) => {
      if (!save || !outDir || value === null || value === undefined) return null;
      const file = path.join(outDir, name);
      await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      files[name] = file;
      return file;
    };
    if (save) {
      await writeFile('source.html', html?.content ?? null);
      await writeFile('dom.html', dom?.content ?? null);
      await writeFile('text.txt', text?.content ?? null);
      if (content) {
        await writeFile('article.json', content);
        await writeFile('article.md', content.markdown);
        await writeFile('full.md', content.fullMarkdown);
      }
      await writeFile('parse.json', parsed);
      await writeFile('frames.json', frames);
      await writeFile('images.json', images);
      await writeFile('network.json', network);
      await writeFile('cookies.json', cookies);
    }
    let bundleScreenshot = null;
    if (shot && save && outDir) {
      const extension = shot.format === 'jpeg' ? 'jpg' : 'png';
      bundleScreenshot = path.join(outDir, `screenshot.${extension}`);
      await fs.copyFile(shot.path, bundleScreenshot).catch(() => {});
      if (bundleScreenshot) files[`screenshot.${extension}`] = bundleScreenshot;
    }
    const manifest = {
      ok: true,
      url: targetUrl,
      finalUrl: targetUrl,
      title: await tab.page.title().catch(() => ''),
      status: tab.status,
      contentType: tab.contentType,
      headers: tab.headers,
      capturedAt: new Date().toISOString(),
      mode: this.chrome.attached ? 'attached' : 'managed',
      profile: this.profiles.resolve(tab.profile, { create: false }),
      directory: outDir,
      files,
      counts: {
        htmlChars: html?.chars ?? null,
        domChars: dom?.chars ?? null,
        textChars: text?.chars ?? null,
        markdownChars: content?.markdown?.length ?? null,
        fullMarkdownChars: content?.fullMarkdown?.length ?? null,
        links: parsed?.links?.length ?? null,
        tables: parsed?.tables?.length ?? null,
        forms: parsed?.forms?.length ?? null,
        images: images?.images?.length ?? null,
        shadow: parsed?.shadow?.length ?? null,
        frames: frames?.frames?.length ?? null,
        network: network?.requests?.length ?? null,
        downloadedImages: images?.downloaded?.length ?? null,
      },
      scrollToLoad: Boolean(scrollToLoad),
      fullPage: Boolean(fullPage),
      annotate: Boolean(annotate),
      textPreview: text?.content?.slice(0, 4_000) ?? '',
      markdownPreview: content?.markdown?.slice(0, 4_000) ?? '',
      links: parsed?.links ?? [],
      screenshotPath: bundleScreenshot ?? shot?.path ?? null,
      screenshotSourcePath: shot?.path ?? null,
      annotations: shot?.annotations,
      networkBodies: includeNetworkBodies,
      warnings,
    };
    if (save && outDir) {
      const manifestPath = path.join(outDir, 'manifest.json');
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      files['manifest.json'] = manifestPath;
    }
    if (inline || !save) {
      return {
        ...manifest,
        inline: true,
        html: html?.content,
        dom: dom?.content,
        text: text?.content,
        markdown: content?.markdown,
        fullMarkdown: content?.fullMarkdown,
        article: content,
        parse: parsed,
        frames,
        images,
        network,
        cookies,
        screenshot: shot,
      };
    }
    return manifest;
  }

  /**
   * Extract JSON that matches a schema from the active page. Deterministic
   * sources (DOM selectors, meta tags, JSON-LD) run first; missing fields can
   * be filled by the configured OpenAI-compatible LLM endpoint.
   */
  async extract({
    tabId,
    url,
    schema,
    llmFallback = true,
    mode,
    save = false,
    html,
    maxTextChars = 12_000,
  } = {}) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
      throw badRequest('schema must be a JSON object');
    }
    let tab;
    let opened = null;
    if (url) {
      opened = await this.open({ url, newTab: true });
      tab = await this.getTab(opened.tab.id);
    } else {
      tab = await this.getTab(tabId);
    }
    const pageData = await collectPage(tab.page, {
      includeMeta: true,
      includeText: true,
      includeLinks: false,
      includeTables: false,
      includeForms: false,
      includeJsonLd: true,
      includeShadow: false,
      maxTextChars: Math.max(1_000, Math.min(Number(maxTextChars) || 12_000, 100_000)),
    });
    let htmlContent = html;
    if (htmlContent === undefined && mode !== 'jsonld' && llmFallback !== false) {
      const source = await this.source({ tabId: tab.id, format: 'html', save: false }).catch(() => null);
      htmlContent = source?.content;
    }
    const result = await extractPage(tab.page, schema, {
      pageData,
      llmFallback,
      mode,
      llm: this.config.llm,
      html: htmlContent,
    });
    result.tabId = tab.id;
    if (save) {
      const file = path.join(
        this.config.pagesDir,
        `${timestampSlug()}-extract-${safeHost(tab.page.url())}-${tab.id}.json`,
      );
      await fs.writeFile(file, JSON.stringify(result, null, 2), 'utf8');
      result.path = file;
    }
    return result;
  }

  /**
   * Breadth-first crawl of a site or link list. Each page gets the full scrape
   * bundle; same-domain, include/exclude regex and depth/page limits apply.
   */
  async crawl({
    url,
    urls,
    maxPages = 5,
    maxDepth = 1,
    sameDomain = true,
    delayMs = 800,
    includePattern,
    excludePattern,
    linkSelector,
    tabId,
    newTab = true,
    scrollToLoad = false,
    waitForSelector,
    waitMs = 0,
    save = true,
    directory,
    ...scrapeOptions
  } = {}) {
    const starts = [...new Set([...(Array.isArray(urls) ? urls : []), ...(url ? [url] : [])].filter(Boolean))];
    if (starts.length === 0) throw badRequest('url or urls is required');
    const include = includePattern ? new RegExp(includePattern) : null;
    const exclude = excludePattern ? new RegExp(excludePattern) : null;
    const firstUrl = normalizeUrl(starts[0]);
    const startHost = (() => {
      try { return new URL(firstUrl).hostname; } catch { return null; }
    })();
    const baseDir = path.resolve(
      this.config.scrapesDir,
      directory || `${timestampSlug()}-crawl-${safeHost(firstUrl)}`,
    );
    const crawlDir = await this.#uniqueDirectory(baseDir);
    if (save) await fs.mkdir(path.join(crawlDir, 'pages'), { recursive: true });
    const queue = starts.map((value) => ({ url: normalizeUrl(value), depth: 0 }));
    const visited = new Set(queue.map((item) => item.url));
    const records = [];
    const errors = [];
    let pageTabId = tabId;
    let ownsTab = false;
    let first = true;
    let processed = 0;

    try {
      while (queue.length > 0 && processed < Math.max(1, Number(maxPages) || 5)) {
        const item = queue.shift();
        if (first) {
          if (tabId) {
            pageTabId = tabId;
            await this.navigate({ url: item.url, tabId: pageTabId, waitUntil: 'domcontentloaded' });
          } else {
            const opened = await this.open({ url: item.url, newTab: Boolean(newTab) });
            pageTabId = opened.tab.id;
            ownsTab = true;
          }
          first = false;
        } else {
          await this.navigate({ url: item.url, tabId: pageTabId, waitUntil: 'domcontentloaded' });
        }
        const pageDir = save
          ? path.join(crawlDir, 'pages', `${String(processed).padStart(3, '0')}-${safeHost(item.url)}`)
          : undefined;
        let result;
        try {
          result = await this.scrape({
            tabId: pageTabId,
            scrollToLoad,
            waitForSelector,
            waitMs,
            save,
            directory: pageDir,
            includeImages: scrapeOptions.includeImages ?? false,
            includeScreenshot: scrapeOptions.includeScreenshot ?? false,
            ...scrapeOptions,
            includeParse: true,
          });
        } catch (error) {
          errors.push({ url: item.url, depth: item.depth, error: String(error?.message ?? error) });
          processed += 1;
          continue;
        }
        let links = result.links ?? [];
        if (linkSelector) {
          const selected = await this.getTab(pageTabId)
            .then((tab) => tab.page.locator(linkSelector).evaluateAll((elements) => elements.map((el) => el.href).filter(Boolean)))
            .catch(() => []);
          if (selected.length > 0) links = selected;
        }
        let added = 0;
        if (item.depth < maxDepth) {
          for (const link of links) {
            const href = typeof link === 'string' ? link : link?.href;
            if (!href) continue;
            let absolute;
            try { absolute = new URL(href, item.url).href; } catch { continue; }
            if (!/^https?:/i.test(absolute)) continue;
            if (sameDomain && startHost) {
              try {
                if (new URL(absolute).hostname !== startHost) continue;
              } catch {
                continue;
              }
            }
            if (include && !include.test(absolute)) continue;
            if (exclude && exclude.test(absolute)) continue;
            const key = absolute.split('#')[0];
            if (visited.has(key)) continue;
            visited.add(key);
            queue.push({ url: key, depth: item.depth + 1 });
            added += 1;
          }
        }
        records.push({
          url: item.url,
          finalUrl: result.url,
          depth: item.depth,
          title: result.title,
          directory: result.directory,
          counts: result.counts,
          discoveredLinks: added,
          error: null,
        });
        if (save) {
          await fs.appendFile(
            path.join(crawlDir, 'index.jsonl'),
            `${JSON.stringify(records[records.length - 1])}
`,
          );
        }
        processed += 1;
        if (delayMs > 0 && queue.length > 0 && processed < maxPages) {
          await sleep(Math.min(60_000, Number(delayMs) || 0));
        }
      }
    } finally {
      if (pageTabId && ownsTab) {
        await this.closeTab({ tabId: pageTabId }).catch(() => {});
      }
    }
    const summary = {
      ok: errors.length === 0,
      crawlDir: save ? crawlDir : null,
      maxPages,
      maxDepth,
      visited: visited.size,
      processed,
      records,
      errors,
      files: save ? { index: path.join(crawlDir, 'index.jsonl') } : {},
    };
    if (save) await fs.writeFile(path.join(crawlDir, 'crawl.json'), JSON.stringify(summary, null, 2));
    return summary;
  }

  /**
   * Local object detection + scene recognition on a page screenshot, element or
   * image file. Models are bundled; no cloud calls are made.
   */
  async vision({
    tabId,
    selector,
    fullPage = false,
    imagePath,
    threshold = 0.35,
    topk = 8,
    includeOcr = true,
    lang,
    action,
  } = {}) {
    if (action) {
      if (action === 'status') return { action: 'status', ...this.visionService.status() };
      if (action === 'disable' || action === 'unload') {
        return { action: 'disabled', ...(await this.visionService.unload()) };
      }
      if (action === 'enable' || action === 'load') {
        return { action: 'enabled', ...(await this.visionService.enable()) };
      }
      if (action !== 'analyze') throw badRequest(`unknown vision action: ${action}`);
    }
    let imageFile;
    let tab = null;
    let screenshotPath = null;
    if (imagePath) {
      imageFile = path.resolve(String(imagePath));
      await fs.access(imageFile);
    } else {
      tab = await this.getTab(tabId);
      const shot = await this.screenshot({ tabId: tab.id, selector, fullPage: Boolean(fullPage) });
      imageFile = shot.path;
      screenshotPath = shot.path;
    }
    const result = await this.visionService.analyze(imageFile, {
      threshold: Number(threshold ?? 0.35),
      topk: Number(topk ?? 8),
    });
    if (includeOcr) {
      try {
        const buffer = await fs.readFile(imageFile);
        result.ocr = await this.ocrService.recognize(buffer, { lang });
      } catch (error) {
        result.warnings = [
          ...(result.warnings ?? []),
          { part: 'ocr', error: String(error?.message ?? error) },
        ];
      }
    }
    return {
      tabId: tab?.id,
      imagePath: imageFile,
      screenshotPath,
      ...result,
    };
  }

  /**
   * Ask the DSH client to close the AI Browser tab. The live page polls
   * /v1/state, forwards a close message to the DSH parent, then stops polling;
   * Chrome is closed after a grace period so the tab can disappear first.
   */
  requestPanelClose({ delayMs = 5000 } = {}) {
    this.panelCloseActive = true;
    this.panelOpen.clear();
    if (this.panelCloseTimer) clearTimeout(this.panelCloseTimer);
    const delay = Math.max(1000, Number(delayMs) || 5000);
    this.panelCloseTimer = setTimeout(() => {
      this.panelCloseTimer = null;
      this.panelCloseActive = false;
      this.shutdown().catch(() => {});
    }, delay);
    this.panelCloseTimer.unref?.();
    return { ok: true, panelClose: true, closesInMs: delay };
  }

  /** Mark that a browser tool in this DSH session asked to see the panel. */
  notePanelOpen(sessionId) {
    const id = String(sessionId ?? '').trim();
    if (!id) return;
    this.panelOpen.set(id, Date.now() + 15_000);
  }

  /** One-shot poll from the DSH client: true only for the requesting session. */
  takePanelOpen(sessionId) {
    const id = String(sessionId ?? '').trim();
    if (!id) return false;
    const expires = this.panelOpen.get(id);
    if (!expires) return false;
    this.panelOpen.delete(id);
    return Date.now() <= expires;
  }

  async shutdown() {
    await this.ocrService.terminate().catch(() => {});
    await this.#quitAllControllers();
    this.#resetTabs();
  }

  async close() {
    // Detach without closing Chrome: the persistent profiles are the point.
    this.tabs.clear();
    this.activeTabId = null;
  }
}
