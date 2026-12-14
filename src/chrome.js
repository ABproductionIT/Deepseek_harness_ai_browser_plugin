import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { sleep } from './util.js';

const STEALTH_SCRIPT = `(() => {
  try {
    // Real Chrome visited through the DevTools protocol normally reports false too;
    // pinning it avoids leaks from launcher flags in other environments.
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => false,
      configurable: true,
    });
  } catch {}

  // Headless/GPU-less Linux reports SwiftShader (or no WebGL at all), which is a
  // strong automation signal. Present a common desktop GPU instead.
  const patch = (proto) => {
    if (!proto || !proto.getParameter) return;
    const original = proto.getParameter;
    proto.getParameter = function (parameter) {
      if (parameter === 37445) return 'Google Inc. (Intel)';
      if (parameter === 37446) {
        return 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)';
      }
      return original.apply(this, arguments);
    };
  };
  try { patch(WebGLRenderingContext.prototype); } catch {}
  try { if (typeof WebGL2RenderingContext !== 'undefined') patch(WebGL2RenderingContext.prototype); } catch {}
})();`;

/** Return the last `lines` lines of a text file, or '' when unreadable. */
function tailFile(file, lines = 25) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

/** True when a CDP endpoint answers /json/version. */
export function probeCdp(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * Decide whether Chrome's sandbox can work in this environment.
 * A setuid-root chrome-sandbox helper is the reliable Linux signal; without it
 * Chrome needs unprivileged user namespaces which containers often forbid.
 * @returns {'auto'|'on'|'off'} effective choice
 */
/** Headless is required only on Linux hosts without an X display. */
function wantsHeadless(config) {
  return Boolean(config.headless) || (process.platform === 'linux' && !process.env.DISPLAY);
}

function sandboxChoice(config) {
  if (config.sandbox === 'on' || config.sandbox === 'off') return config.sandbox;
  if (typeof process.getuid === 'function' && process.getuid() === 0) return 'off';
  const candidates = [];
  try {
    candidates.push(path.join(path.dirname(fs.realpathSync(config.chromePath)), 'chrome-sandbox'));
  } catch {
    /* ignore */
  }
  candidates.push('/opt/google/chrome/chrome-sandbox');
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.uid === 0 && (st.mode & 0o4000) !== 0) return 'on';
    } catch {
      /* ignore */
    }
  }
  return 'auto';
}

function chromeArgs(config, { noSandbox }) {
  const headless = wantsHeadless(config);
  const args = [
    `--remote-debugging-port=${config.cdpPort}`,
    `--remote-debugging-address=127.0.0.1`,
    '--remote-allow-origins=*',
    `--user-data-dir=${config.profileDir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    `--window-size=${config.windowSize}`,
    '--window-position=40,40',
    `--lang=${config.lang}`,
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    '--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-dev-shm-usage',
    '--disable-breakpad',
    '--disable-crash-reporter',
    `--crash-dumps-dir=${path.join(config.dataDir, 'crashes')}`,
    '--disable-component-update',
    '--password-store=basic',
    '--metrics-recording-only',
    '--no-service-autorun',
    '--noerrdialogs',
    'about:blank',
  ];
  if (headless) args.unshift('--headless=new');
  if (noSandbox) args.push('--no-sandbox');
  return args;
}

/**
 * Owns the real Google Chrome process and the Playwright CDP connection.
 * Chrome is launched once with a persistent profile and deliberately left
 * running when browserd stops, so cookies, history and warm sessions survive
 * restarts and the next attach looks like the same ordinary user.
 */
export class ChromeController {
  /** @param {ReturnType<import('./config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.browser = null;
    this.context = null;
    this.connecting = null;
    this.launching = null;
    this.noSandbox = sandboxChoice(config) === 'off';
    this.version = null;
    this.lastError = null;
    this.startedAt = null;
  }

  async cdpInfo() {
    const info = await probeCdp(this.config.cdpPort);
    if (info) this.version = info.Browser ?? null;
    return info;
  }

  async isConnected() {
    return Boolean(this.browser?.isConnected());
  }

  async ensure() {
    if (this.browser?.isConnected() && this.context) return this.browser;
    if (this.connecting) return this.connecting;
    this.connecting = this.#connectOrLaunch().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async #connectOrLaunch() {
    const info = await this.cdpInfo();
    if (!info) await this.#launch();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.config.cdpPort}`, {
      timeout: 30_000,
    });
    browser.on('disconnected', () => {
      this.browser = null;
      this.context = null;
    });
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close();
      throw new Error('Chrome exposed no browser context over CDP');
    }
    context.setDefaultTimeout(this.config.defaultTimeoutMs);
    context.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
    await context.addInitScript({ content: STEALTH_SCRIPT });
    for (const page of context.pages()) {
      page.evaluate(STEALTH_SCRIPT).catch(() => {});
    }
    this.browser = browser;
    this.context = context;
    this.startedAt = new Date().toISOString();
    return browser;
  }

  async #launch() {
    if (this.launching) return this.launching;
    this.launching = this.#doLaunch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  async #doLaunch() {
    fs.mkdirSync(this.config.profileDir, { recursive: true });
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    this.#cleanStaleLocks();

    const attempts = [];
    if (this.noSandbox) attempts.push({ noSandbox: true, label: 'no-sandbox' });
    else {
      attempts.push({ noSandbox: false, label: 'sandbox' });
      attempts.push({ noSandbox: true, label: 'no-sandbox' });
    }

    let lastTail = '';
    for (const attempt of attempts) {
      const args = chromeArgs(this.config, attempt);
      fs.appendFileSync(
        this.config.chromeLogFile,
        `\n[${new Date().toISOString()}] launch (${attempt.label}): ${this.config.chromePath} ${args.join(' ')}\n`,
      );
      const logFd = fs.openSync(this.config.chromeLogFile, 'a');
      const child = spawn(this.config.chromePath, args, {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: process.env,
      });
      child.unref();
      fs.closeSync(logFd);

      let exited = null;
      child.once('exit', (code, signal) => {
        exited = { code, signal };
      });

      const deadline = Date.now() + 25_000;
      while (Date.now() < deadline) {
        await sleep(250);
        if (exited) break;
        const info = await this.cdpInfo();
        if (info) {
          this.noSandbox = attempt.noSandbox;
          return info;
        }
      }
      lastTail = tailFile(this.config.chromeLogFile, 40);
      if (exited && attempt.label === 'sandbox' && /sandbox|SUID|zygote/i.test(lastTail)) {
        continue;
      }
      if (exited) {
        this.lastError = `Chrome exited early (code ${exited.code ?? '?'})`;
        throw new Error(`${this.lastError}. See ${this.config.chromeLogFile}\n${lastTail}`);
      }
      // Still running without a CDP answer: do not stack another instance.
      this.lastError = 'Chrome did not open its DevTools endpoint in time';
      throw new Error(`${this.lastError}. See ${this.config.chromeLogFile}\n${lastTail}`);
    }
    this.lastError = 'Chrome could not be started';
    throw new Error(`${this.lastError}. See ${this.config.chromeLogFile}\n${lastTail}`);
  }

  /** Remove profile singleton links left by a Chrome that no longer exists. */
  #cleanStaleLocks() {
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      const file = path.join(this.config.profileDir, name);
      try {
        const st = fs.lstatSync(file);
        if (!st.isSymbolicLink()) continue;
        const target = fs.readlinkSync(file);
        const pid = Number.parseInt(target.split('-').pop() ?? '', 10);
        let alive = false;
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
        }
        if (!alive) fs.unlinkSync(file);
      } catch {
        /* absent or unreadable: nothing to clean */
      }
    }
  }

  async status() {
    const info = await this.cdpInfo();
    return {
      running: Boolean(info),
      connected: await this.isConnected(),
      browser: info?.Browser ?? this.version ?? null,
      cdpPort: this.config.cdpPort,
      profileDir: this.config.profileDir,
      headless: wantsHeadless(this.config),
      noSandbox: this.noSandbox,
      startedAt: this.startedAt,
      lastError: this.lastError,
    };
  }

  /** Explicitly quit Chrome. Normal server shutdown keeps it alive. */
  async quit() {
    if (this.browser?.isConnected()) {
      await this.browser.close().catch(() => {});
    } else {
      const info = await this.cdpInfo();
      if (info?.webSocketDebuggerUrl) {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.config.cdpPort}`).catch(() => null);
        if (browser) await browser.close().catch(() => {});
      }
    }
    this.browser = null;
    this.context = null;
  }
}
