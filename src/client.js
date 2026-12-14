import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { sleep } from './util.js';

/** Thrown for non-2xx REST answers. */
export class BrowserdApiError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'BrowserdApiError';
    this.status = status;
    this.details = details;
  }
}

/** One HTTP client shared by the MCP bridge and the native DSH plugin. */
export class BrowserdClient {
  /**
   * @param {{config?: ReturnType<import('./config.js').loadConfig>, baseUrl?: string, token?: string, autoStart?: boolean, timeoutMs?: number}} [options]
   */
  constructor(options = {}) {
    this.config = options.config ?? loadConfig();
    this.baseUrl = (options.baseUrl ?? `http://${this.config.host}:${this.config.port}`).replace(/\/+$/, '');
    this.token = options.token ?? this.config.token;
    this.autoStart = options.autoStart !== false;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.checkedAt = 0;
    this.starting = null;
  }

  async #health() {
    try {
      const res = await fetch(`${this.baseUrl}/healthz`, { signal: AbortSignal.timeout(1200) });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  async ensureServer() {
    if (Date.now() - this.checkedAt < 5_000) return;
    if (await this.#health()) {
      this.checkedAt = Date.now();
      return;
    }
    if (!this.autoStart) throw new Error(`browserd is not reachable at ${this.baseUrl}`);
    if (!this.starting) {
      this.starting = this.#startServer().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
    this.checkedAt = Date.now();
  }

  async #startServer() {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    const logFd = fs.openSync(path.join(this.config.dataDir, 'browserd.log'), 'a');
    const args = [
      path.join(this.config.root, 'bin', 'browserd.js'),
      '--port',
      String(this.config.port),
      '--cdp-port',
      String(this.config.cdpPort),
      '--data-dir',
      this.config.dataDir,
      '--profile',
      this.config.profileDir,
      '--chrome',
      this.config.chromePath,
    ];
    if (this.config.headless) args.push('--headless');
    if (this.config.sandbox === 'off') args.push('--no-sandbox');
    if (this.config.sandbox === 'on') args.push('--sandbox');
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        BROWSERD_DATA_DIR: this.config.dataDir,
        BROWSERD_PORT: String(this.config.port),
        BROWSERD_CDP_PORT: String(this.config.cdpPort),
        BROWSERD_TOKEN: this.token,
      },
    });
    child.unref();
    fs.closeSync(logFd);

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (await this.#health()) return;
    }
    let tail = '';
    try {
      tail = fs.readFileSync(path.join(this.config.dataDir, 'browserd.log'), 'utf8').trimEnd().split('\n').slice(-20).join('\n');
    } catch {
      /* ignore */
    }
    throw new Error(`browserd did not start on ${this.baseUrl}\n${tail}`);
  }

  async #raw(method, pathname, body, { query, timeoutMs, signal } = {}) {
    const url = new URL(this.baseUrl + pathname);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    const timeout = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined && body !== null) headers['content-type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined || body === null ? undefined : JSON.stringify(body),
      signal: combined,
    });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      let details;
      let message = `${method} ${pathname} failed with HTTP ${res.status}`;
      try {
        details = await res.json();
        message = details.error || details.message || message;
      } catch {
        /* ignore */
      }
      throw new BrowserdApiError(res.status, message, details);
    }
    if (type.includes('application/json')) return res.json();
    return res.text();
  }

  async request(method, pathname, body, options = {}) {
    await this.ensureServer();
    try {
      return await this.#raw(method, pathname, body, options);
    } catch (error) {
      if (error instanceof BrowserdApiError) throw error;
      // A server restart or a cold start can race the first request.
      this.checkedAt = 0;
      await this.ensureServer();
      return this.#raw(method, pathname, body, options);
    }
  }
}
