/**
 * Batch runner for the browser service.
 *
 * Jobs are JSON files plus JSONL progress/result logs under `<dataDir>/jobs`.
 * Workers use dedicated Chrome tabs, a shared per-domain rate limiter, bounded
 * retries with exponential backoff, and a checkpoint after every task (and
 * after every candidate of a list→detail task). A stopped or crashed job can
 * be resumed without repeating completed work.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractPage } from './extract.js';
import { normalizeUrl } from './session.js';
import { sleep } from './util.js';

export const JOB_STATUSES = [
  'queued',
  'running',
  'stopping',
  'stopped',
  'completed',
  'failed',
  'interrupted',
];

const MAX_WORKERS = 6;
const RETRYABLE_HTTP = new Set([408, 425, 429, 500, 502, 503, 504]);
const BROWSER_ERROR = /browser has been closed|target page, context or browser has been closed|target closed|browser has disconnected|connect ECONNREFUSED|ECONNREFUSED|WebSocket|CDP|protocol error/i;
const BLOCK_TEXT =
  /access denied|attention required|verify you are human|unusual traffic|too many requests|request blocked|checking your browser|just a moment|are you a robot|not a robot|complete the captcha/i;

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function now() {
  return new Date().toISOString();
}

function safeDirName(value) {
  return String(value ?? 'task')
    .replace(/[^\w.\-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100) || 'task';
}

function csvEscape(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Shared, cross-job per-domain request pacing. */
export class DomainLimiter {
  constructor() {
    /** @type {Map<string, number>} */
    this.nextAt = new Map();
  }

  async acquire(hostname, rate = {}) {
    const specific =
      typeof rate.perDomain?.[hostname] === 'number'
        ? { requestsPerSecond: rate.perDomain[hostname] }
        : rate.perDomain?.[hostname];
    const rps = Number(specific?.requestsPerSecond ?? specific?.rps ?? rate.defaultRps ?? 2);
    const minInterval = Math.max(
      0,
      Number(specific?.minIntervalMs ?? rate.defaultMinIntervalMs ?? (rps > 0 ? 1000 / rps : 0)),
    );
    if (minInterval <= 0) return 0;
    const started = Date.now();
    for (;;) {
      const current = Date.now();
      const next = this.nextAt.get(hostname) ?? 0;
      const wait = next - current;
      if (wait <= 0) {
        this.nextAt.set(hostname, current + minInterval);
        return current - started;
      }
      await sleep(wait);
    }
  }
}

class TaskRetryError extends Error {
  constructor(message, { retryable = true, code, status, retryAfterMs } = {}) {
    super(message);
    this.name = 'TaskRetryError';
    this.retryable = retryable;
    this.code = code ?? null;
    this.status = status ?? null;
    this.retryAfterMs = retryAfterMs ?? null;
  }
}

function normalizeRateLimit(input) {
  if (!input || typeof input !== 'object') return { defaultRps: 2, perDomain: {} };
  return {
    defaultRps: Number(input.defaultRps ?? input.requestsPerSecond ?? input.rps ?? 2),
    defaultMinIntervalMs: input.defaultMinIntervalMs ?? input.minIntervalMs,
    perDomain: input.perDomain && typeof input.perDomain === 'object' ? input.perDomain : {},
  };
}

function normalizePagination(input) {
  if (!input || typeof input !== 'object') return null;
  if (!input.nextSelector) return null;
  return {
    nextSelector: String(input.nextSelector),
    maxPages: clamp(input.maxPages, 1, 500, 3),
    mode: input.mode === 'click' ? 'click' : 'auto',
    delayMs: clamp(input.delayMs, 0, 60_000, 250),
  };
}

function normalizeScenario(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.type !== 'list-detail') {
    throw new Error(`unsupported scenario type: ${input.type ?? '(missing)'} (supported: list-detail)`);
  }
  const list = input.list ?? {};
  const candidates = list.candidates ?? input.candidates ?? {};
  const selector = list.candidateSelector ?? list.selector ?? candidates.selector ?? input.candidateSelector;
  if (!selector) throw new Error('list-detail scenario requires list.candidateSelector');
  const details = input.details ?? input.detail ?? {};
  return {
    type: 'list-detail',
    list: {
      candidateSelector: String(selector),
      hrefAttribute: list.hrefAttribute ?? candidates.hrefAttribute ?? 'href',
      textSelector: list.textSelector ?? candidates.textSelector,
      filter: list.filter ?? candidates.filter ?? input.filter ?? null,
      maxCandidates: clamp(list.maxCandidates ?? candidates.maxCandidates ?? input.maxCandidates, 1, 10_000, 10_000),
      pagination: normalizePagination(list.pagination ?? input.pagination),
    },
    details: {
      schema: details.schema ?? details.extract?.schema ?? input.detailSchema,
      llmFallback: details.llmFallback ?? details.extract?.llmFallback,
      mode: details.mode ?? details.extract?.mode,
      artifacts: details.artifacts,
    },
  };
}

function normalizeSpec(raw = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('job body must be an object');
  const rawTasks = Array.isArray(raw.tasks) && raw.tasks.length > 0
    ? raw.tasks
    : Array.isArray(raw.urls)
      ? raw.urls
      : raw.url
        ? [raw.url]
        : [];
  if (rawTasks.length === 0) throw new Error('tasks, urls, or url is required');
  const schema = raw.schema ?? raw.extract?.schema ?? raw.extractSchema;
  const scenario = normalizeScenario(raw.scenario);
  const spec = {
    name: String(raw.name ?? raw.title ?? '').slice(0, 200),
    profile: raw.profile ? String(raw.profile).trim() : null,
    concurrency: clamp(raw.concurrency, 1, MAX_WORKERS, 3),
    rateLimit: normalizeRateLimit(raw.rateLimit),
    maxAttempts: clamp(raw.maxAttempts ?? raw.retries, 1, 20, 3),
    backoff: {
      baseMs: clamp(raw.backoff?.baseMs ?? raw.backoffMs, 50, 3_600_000, 800),
      factor: clamp(raw.backoff?.factor, 1, 10, 2),
      maxMs: clamp(raw.backoff?.maxMs, 100, 3_600_000, 30_000),
      jitter: clamp(raw.backoff?.jitter, 0, 1, 0.2),
    },
    waitUntil: ['domcontentloaded', 'load', 'networkidle', 'commit'].includes(raw.waitUntil)
      ? raw.waitUntil
      : 'domcontentloaded',
    waitForSelector: raw.waitForSelector,
    waitMs: clamp(raw.waitMs, 0, 120_000, 0),
    capture: {
      schema,
      llmFallback: raw.llmFallback ?? raw.extract?.llmFallback ?? true,
      mode: raw.extract?.mode ?? raw.mode,
    },
    scenario,
    artifacts: {
      enabled: raw.artifacts?.enabled !== false && raw.artifacts !== false,
      html: raw.artifacts?.html !== false,
      dom: raw.artifacts?.dom !== false,
      text: raw.artifacts?.text !== false,
      markdown: raw.artifacts?.markdown !== false,
      parse: raw.artifacts?.parse !== false,
      network: raw.artifacts?.network !== false,
      networkBodies: raw.artifacts?.networkBodies !== false,
      screenshot: raw.artifacts?.screenshot !== false,
      fullPage: Boolean(raw.artifacts?.fullPage),
      images: Boolean(raw.artifacts?.images),
      media: Boolean(raw.artifacts?.media ?? raw.artifacts?.images),
      frames: Boolean(raw.artifacts?.frames),
      cookies: Boolean(raw.artifacts?.cookies),
      maxNetwork: clamp(raw.artifacts?.maxNetwork, 1, 500, 200),
    },
    captcha: {
      enabled: raw.captcha?.enabled !== false && raw.captcha !== false,
      action: raw.captcha?.action === 'report' ? 'report' : 'solve',
      solveTimeoutMs: clamp(raw.captcha?.solveTimeoutMs, 500, 120_000, 8_000),
      waitMs: clamp(raw.captcha?.waitMs, 500, 300_000, 15_000),
    },
    retryOnBlock: raw.retryOnBlock !== false,
    restartChromeOnBrowserError: raw.restartChromeOnBrowserError !== false,
    watchdog: raw.watchdog !== false,
    watchdogMs: clamp(raw.watchdogMs, 1_000, 120_000, 5_000),
    autoResume: Boolean(raw.autoResume),
    webhook: null,
    scrollToLoad: Boolean(raw.scrollToLoad),
  };
  if (scenario) {
    spec.capture.schema = spec.capture.schema ?? scenario.details.schema;
    if (scenario.details.llmFallback !== undefined) spec.capture.llmFallback = scenario.details.llmFallback !== false;
    if (scenario.details.mode) spec.capture.mode = scenario.details.mode;
  }
  if (raw.webhook) {
    const hook = typeof raw.webhook === 'string' ? { url: raw.webhook } : raw.webhook;
    if (hook?.url) {
      spec.webhook = {
        url: String(hook.url),
        events: Array.isArray(hook.events) && hook.events.length > 0
          ? hook.events
          : ['job.completed', 'job.failed', 'task.failed'],
        headers: hook.headers && typeof hook.headers === 'object' ? hook.headers : {},
        timeoutMs: clamp(hook.timeoutMs, 500, 60_000, 10_000),
        secret: hook.secret ? String(hook.secret) : null,
      };
    }
  }
  const tasks = rawTasks.map((rawTask, index) => {
    const task = typeof rawTask === 'string' ? { url: rawTask } : { ...rawTask };
    if (!task.url) throw new Error(`task ${index} has no url`);
    task.url = normalizeUrl(task.url);
    task.id = String(task.id ?? `${String(index).padStart(4, '0')}-${task.url.slice(0, 40)}`).slice(0, 150);
    task.schema = task.schema ?? task.extract?.schema;
    task.llmFallback = task.llmFallback ?? task.extract?.llmFallback;
    task.profile = String(task.profile ?? spec.profile ?? '').trim() || null;
    return task;
  });
  const seenIds = new Set();
  for (const task of tasks) {
    while (seenIds.has(task.id)) task.id = `${task.id}-x`;
    seenIds.add(task.id);
  }
  spec.tasks = tasks;
  return spec;
}

/** Build a fresh job record. */
function buildJob(spec) {
  const id = `job-${new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)}-${randomUUID().slice(0, 6)}`;
  return {
    id,
    name: spec.name || id,
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
    updatedAt: now(),
    status: 'queued',
    runId: null,
    resumes: 0,
    stopRequested: false,
    spec,
    tasks: spec.tasks.map((task) => ({
      id: task.id,
      url: task.url,
      meta: task.meta,
      schema: task.schema,
      llmFallback: task.llmFallback,
      profile: task.profile,
      status: 'pending',
      attempts: 0,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      httpStatus: null,
      finalUrl: null,
      error: null,
      lastError: null,
      data: null,
      extract: null,
      artifactDir: null,
      errors: [],
    })),
    counts: { total: spec.tasks.length, completed: 0, failed: 0, pending: spec.tasks.length, running: 0, skipped: 0 },
    lastError: null,
    webhookErrors: [],
  };
}

function countsOf(job) {
  const counts = { total: job.tasks.length, completed: 0, failed: 0, pending: 0, running: 0, skipped: 0 };
  for (const task of job.tasks) {
    if (task.status === 'completed') counts.completed += 1;
    else if (task.status === 'failed') counts.failed += 1;
    else if (task.status === 'skipped') counts.skipped += 1;
    else if (task.status === 'running') counts.running += 1;
    else counts.pending += 1;
  }
  return counts;
}

export class BatchManager {
  /**
   * @param {import('./session.js').BrowserSession} session
   * @param {ReturnType<import('./config.js').loadConfig>} config
   */
  constructor(session, config) {
    this.session = session;
    this.config = config;
    this.jobsDir = config.jobsDir;
    this.jobs = new Map();
    /** @type {Map<string, Promise<any>>} */
    this.running = new Map();
    this.limiter = new DomainLimiter();
    this.restarting = null;
    this.ready = this.#load();
  }

  get(id) {
    const job = this.jobs.get(String(id));
    if (!job) throw Object.assign(new Error(`unknown job: ${id}`), { status: 404 });
    return job;
  }

  async create(rawSpec) {
    await this.ready;
    const spec = normalizeSpec(rawSpec);
    // Snapshot each task's profile so a later default-profile switch or resume
    // never moves existing work to another browser profile.
    spec.profile = this.session.profiles.resolve(spec.profile, { create: true }).name;
    for (const task of spec.tasks) {
      task.profile = this.session.profiles.resolve(task.profile ?? spec.profile, { create: true }).name;
      if (!task.schema && spec.capture.schema) task.schema = spec.capture.schema;
    }
    const job = buildJob(spec);
    this.jobs.set(job.id, job);
    await fs.mkdir(this.#jobDir(job), { recursive: true });
    await this.#progress(job, 'job.created', { name: job.name, tasks: job.tasks.length });
    await this.#saveJob(job);
    this.#start(job);
    return this.snapshot(job);
  }

  async list() {
    await this.ready;
    return [...this.jobs.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((job) => this.snapshot(job, false));
  }

  async status(id, { includeTasks = true } = {}) {
    await this.ready;
    return this.snapshot(this.get(id), includeTasks);
  }

  async stop(id, { timeoutMs = 15_000 } = {}) {
    await this.ready;
    const job = this.get(id);
    if (!['running', 'queued', 'stopping'].includes(job.status)) return this.snapshot(job);
    job.stopRequested = true;
    job.status = 'stopping';
    await this.#saveJob(job);
    await this.#progress(job, 'job.stop-requested', {});
    const running = this.running.get(job.id);
    if (running) await Promise.race([running.catch(() => {}), sleep(timeoutMs)]);
    return this.snapshot(job);
  }

  async resume(id, overrides = {}) {
    await this.ready;
    const job = this.get(id);
    if (this.running.has(job.id) || ['running', 'queued', 'stopping'].includes(job.status)) {
      throw Object.assign(new Error('job is still running; stop it before resuming'), { status: 409 });
    }
    for (const task of job.tasks) {
      if (task.status === 'completed' || task.status === 'skipped') continue;
      task.status = 'pending';
      task.attempts = 0;
      task.error = null;
      task.lastError = null;
    }
    job.stopRequested = false;
    job.status = 'queued';
    job.finishedAt = null;
    job.lastError = null;
    job.resumes += 1;
    if (overrides.concurrency !== undefined) job.spec.concurrency = clamp(overrides.concurrency, 1, MAX_WORKERS, job.spec.concurrency);
    await this.#saveJob(job);
    await this.#progress(job, 'job.resumed', { resumes: job.resumes });
    this.#start(job);
    return this.snapshot(job);
  }

  async remove(id) {
    await this.ready;
    const job = this.get(id);
    if (this.running.has(job.id) || ['running', 'queued', 'stopping'].includes(job.status)) {
      throw Object.assign(new Error('job is still running; stop it before deleting'), { status: 409 });
    }
    this.jobs.delete(job.id);
    await fs.rm(this.#jobDir(job), { recursive: true, force: true }).catch(() => {});
    return { ok: true, id: job.id };
  }

  snapshot(job, includeTasks = true) {
    const snapshot = {
      id: job.id,
      name: job.name,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      updatedAt: job.updatedAt,
      runId: job.runId,
      resumes: job.resumes,
      counts: job.counts,
      stopRequested: job.stopRequested,
      lastError: job.lastError,
      spec: {
        name: job.spec.name,
        profile: job.spec.profile,
        concurrency: job.spec.concurrency,
        maxAttempts: job.spec.maxAttempts,
        rateLimit: job.spec.rateLimit,
        capture: job.spec.capture,
        scenario: job.spec.scenario,
        artifacts: job.spec.artifacts,
        watchdog: job.spec.watchdog,
        watchdogMs: job.spec.watchdogMs,
      },
      directory: this.#jobDir(job),
      progressFile: path.join(this.#jobDir(job), 'progress.jsonl'),
      resultsFile: path.join(this.#jobDir(job), 'results.jsonl'),
    };
    if (includeTasks) {
      snapshot.tasks = job.tasks.map((task) => ({
        id: task.id,
        url: task.url,
        profile: task.profile,
        status: task.status,
        attempts: task.attempts,
        httpStatus: task.httpStatus,
        finalUrl: task.finalUrl,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        durationMs: task.durationMs,
        error: task.error,
        lastError: task.lastError,
        data: task.data,
        extract: task.extract,
        artifactDir: task.artifactDir,
        errors: task.errors,
        errorCount: task.errors.length,
      }));
    }
    return snapshot;
  }

  /** Export the job's task records as JSON or CSV. */
  async export(id, format = 'json') {
    await this.ready;
    const job = this.get(id);
    const kind = String(format || 'json').toLowerCase();
    if (kind === 'csv') {
      const header = [
        'taskId',
        'url',
        'profile',
        'finalUrl',
        'status',
        'httpStatus',
        'attempts',
        'error',
        'durationMs',
        'data',
        'artifactDir',
        'startedAt',
        'finishedAt',
      ];
      const lines = [header.join(',')];
      for (const task of job.tasks) {
        lines.push(
          [
            task.id,
            task.url,
            task.profile,
            task.finalUrl,
            task.status,
            task.httpStatus,
            task.attempts,
            task.error,
            task.durationMs,
            task.data,
            task.artifactDir,
            task.startedAt,
            task.finishedAt,
          ]
            .map(csvEscape)
            .join(','),
        );
      }
      return {
        jobId: job.id,
        format: 'csv',
        fileName: `${safeDirName(job.id)}.csv`,
        contentType: 'text/csv; charset=utf-8',
        content: `${lines.join('\n')}\n`,
      };
    }
    return {
      jobId: job.id,
      format: 'json',
      fileName: `${safeDirName(job.id)}.json`,
      contentType: 'application/json; charset=utf-8',
      content: JSON.stringify(
        {
          id: job.id,
          name: job.name,
          status: job.status,
          createdAt: job.createdAt,
          finishedAt: job.finishedAt,
          counts: job.counts,
          spec: job.spec,
          tasks: job.tasks.map((task) => ({
            id: task.id,
            url: task.url,
            finalUrl: task.finalUrl,
            status: task.status,
            httpStatus: task.httpStatus,
            attempts: task.attempts,
            startedAt: task.startedAt,
            finishedAt: task.finishedAt,
            durationMs: task.durationMs,
            error: task.error,
            data: task.data,
            extract: task.extract,
            artifactDir: task.artifactDir,
            errors: task.errors,
          })),
        },
        null,
        2,
      ),
    };
  }

  async shutdown() {
    await this.ready.catch(() => {});
    const running = [...this.running.values()];
    for (const job of this.jobs.values()) {
      if (job.status === 'running' || job.status === 'queued') job.stopRequested = true;
    }
    await Promise.race([
      Promise.allSettled(running).catch(() => {}),
      sleep(5_000),
    ]);
  }

  #jobDir(job) {
    return path.join(this.jobsDir, job.id);
  }

  async #load() {
    await fs.mkdir(this.jobsDir, { recursive: true });
    let entries = [];
    try {
      entries = await fs.readdir(this.jobsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(this.jobsDir, entry.name, 'job.json');
      try {
        const job = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!job?.id || !Array.isArray(job.tasks) || !job.spec) continue;
        // A process that died mid-run leaves running tasks behind.
        if (['running', 'queued', 'stopping'].includes(job.status)) {
          job.status = job.stopRequested ? 'stopped' : 'interrupted';
          for (const task of job.tasks) {
            if (task.status === 'running') task.status = 'pending';
          }
        }
        const recovered = await this.#readResults(job);
        if (recovered > 0) await this.#saveJob(job);
        job.counts = countsOf(job);
        this.jobs.set(job.id, job);
      } catch {
        /* skip unreadable job directories */
      }
    }
    for (const job of this.jobs.values()) {
      if (job.spec.autoResume && ['interrupted', 'stopped'].includes(job.status)) {
        setTimeout(() => {
          this.resume(job.id).catch(() => {});
        }, 500);
      }
    }
  }

  /** Reconcile results.jsonl with job.json after a crash. */
  async #readResults(job) {
    let changed = 0;
    try {
      const text = await fs.readFile(path.join(this.#jobDir(job), 'results.jsonl'), 'utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let result;
        try {
          result = JSON.parse(line);
        } catch {
          continue;
        }
        const task = job.tasks.find((item) => item.id === result.taskId);
        if (!task || task.status === 'completed') continue;
        if (result.status === 'completed') {
          task.status = 'completed';
          task.data = result.data ?? null;
          task.extract = result.extract ?? null;
          task.finalUrl = result.finalUrl ?? task.finalUrl;
          task.httpStatus = result.httpStatus ?? task.httpStatus;
          task.attempts = result.attempts ?? task.attempts;
          task.artifactDir = result.artifactDir ?? task.artifactDir;
          task.startedAt = result.startedAt ?? task.startedAt;
          task.finishedAt = result.finishedAt ?? task.finishedAt;
          task.durationMs = result.durationMs ?? task.durationMs;
          changed += 1;
        }
      }
    } catch {
      /* no results file yet */
    }
    return changed;
  }

  async #saveJob(job) {
    job.counts = countsOf(job);
    job.updatedAt = now();
    const dir = this.#jobDir(job);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'job.json');
    const temp = `${file}.tmp`;
    await fs.writeFile(temp, JSON.stringify(job, null, 2), 'utf8');
    await fs.rename(temp, file);
  }

  async #progress(job, event, data = {}) {
    const file = path.join(this.#jobDir(job), 'progress.jsonl');
    const record = { at: now(), event, jobId: job.id, runId: job.runId, ...data };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
  }

  async #result(job, task) {
    const file = path.join(this.#jobDir(job), 'results.jsonl');
    const record = {
      taskId: task.id,
      url: task.url,
      profile: task.profile,
      finalUrl: task.finalUrl,
      status: task.status,
      httpStatus: task.httpStatus,
      attempts: task.attempts,
      data: task.data,
      extract: task.extract,
      artifactDir: task.artifactDir,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      durationMs: task.durationMs,
      error: task.error,
      at: now(),
    };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, 'utf8');
  }

  #active(job, runId) {
    return job.runId === runId && !job.stopRequested;
  }

  #start(job) {
    if (this.running.has(job.id)) return;
    const runId = randomUUID();
    job.runId = runId;
    job.status = 'running';
    job.stopRequested = false;
    job.startedAt = job.startedAt ?? now();
    job.finishedAt = null;
    const promise = this.#run(job, runId)
      .catch(async (error) => {
        if (job.runId !== runId) return;
        job.status = 'failed';
        job.lastError = String(error?.message ?? error);
        job.finishedAt = now();
        await this.#progress(job, 'job.error', { error: job.lastError }).catch(() => {});
        await this.#saveJob(job).catch(() => {});
      })
      .finally(() => {
        this.running.delete(job.id);
      });
    this.running.set(job.id, promise);
  }

  async #run(job, runId) {
    await this.#progress(job, 'job.started', { concurrency: job.spec.concurrency });
    const workers = Array.from({ length: job.spec.concurrency }, (_, index) => this.#worker(job, runId, index));
    let watchdog = null;
    if (job.spec.watchdog) {
      watchdog = setInterval(() => {
        if (!this.#active(job, runId)) return;
        const runningProfiles = new Set(
          job.tasks.filter((task) => task.status === 'running').map((task) => task.profile).filter(Boolean),
        );
        if (runningProfiles.size === 0) return;
        (async () => {
          for (const profile of runningProfiles) {
            const status = await this.session.profileStatus(profile).catch(() => null);
            if (status && !status.running && this.#active(job, runId)) {
              await this.#restartBrowser(profile);
              return;
            }
          }
        })().catch(() => {});
      }, job.spec.watchdogMs);
      watchdog.unref?.();
    }
    try {
      await Promise.allSettled(workers);
    } finally {
      if (watchdog) clearInterval(watchdog);
    }
    if (job.runId !== runId) return;
    if (job.stopRequested) {
      job.status = 'stopped';
      for (const task of job.tasks) {
        if (task.status === 'running') task.status = 'pending';
      }
    } else {
      const counts = countsOf(job);
      job.status = counts.completed === 0 && counts.failed > 0 ? 'failed' : 'completed';
    }
    job.finishedAt = now();
    await this.#saveJob(job);
    await this.#progress(job, job.status === 'completed' ? 'job.completed' : `job.${job.status}`, {
      counts: job.counts,
    });
    await this.#notify(job, job.status === 'completed' ? 'job.completed' : 'job.failed', {
      status: job.status,
      counts: job.counts,
      lastError: job.lastError,
    });
  }

  async #worker(job, runId, index) {
    const tabs = { page: null, detail: null };
    try {
      for (;;) {
        if (!this.#active(job, runId)) break;
        const task = job.tasks.find((item) => item.status === 'pending');
        if (!task) break;
        task.status = 'running';
        task.startedAt = now();
        task.startedAt ??= now();
        await this.#saveJob(job).catch(() => {});
        await this.#progress(job, 'task.started', { taskId: task.id, url: task.url, worker: index });
        try {
          await this.#runTask(job, task, runId, tabs);
        } catch (error) {
          if (job.runId !== runId) return;
          task.status = 'failed';
          task.error = String(error?.message ?? error);
          task.finishedAt = now();
          task.durationMs = task.startedAt ? Date.now() - Date.parse(task.startedAt) : null;
          await this.#recordError(job, task, error);
          await this.#saveJob(job).catch(() => {});
          await this.#progress(job, 'task.failed', { taskId: task.id, error: task.error }).catch(() => {});
          await this.#result(job, task).catch(() => {});
          await this.#notify(job, 'task.failed', {
            taskId: task.id,
            url: task.url,
            error: task.error,
            artifacts: task.artifactDir,
          });
        }
      }
    } finally {
      for (const key of ['page', 'detail']) {
        const tabId = tabs[key];
        if (!tabId) continue;
        await this.session.closeTab({ tabId, reason: 'batch' }).catch(() => {});
        tabs[key] = null;
      }
    }
  }

  async #runTask(job, task, runId, tabs) {
    const spec = job.spec;
    let lastError = null;
    for (let attempt = 1; attempt <= spec.maxAttempts; attempt++) {
      if (!this.#active(job, runId)) {
        task.status = 'pending';
        return;
      }
      task.status = 'running';
      task.attempts += 1;
      task.error = null;
      task.lastError = null;
      const token = randomUUID();
      task.attemptToken = token;
      const attemptDir = path.join(this.#jobDir(job), 'artifacts', safeDirName(task.id), `attempt-${task.attempts}`);
      if (spec.artifacts.enabled) task.artifactDir = attemptDir;
      try {
        const result = await this.#attemptTask(job, task, runId, tabs, attemptDir);
        if (job.runId !== runId || task.attemptToken !== token) {
          // A newer run superseded this result; discard it.
          return;
        }
        task.status = 'completed';
        task.data = result.data ?? null;
        task.extract = result.extract ?? null;
        task.finalUrl = result.finalUrl ?? task.url;
        task.httpStatus = result.httpStatus ?? null;
        task.artifactDir = result.artifactDir ?? task.artifactDir;
        task.error = null;
        task.lastError = null;
        task.finishedAt = now();
        task.durationMs = task.startedAt ? Date.now() - Date.parse(task.startedAt) : null;
        await this.#saveJob(job);
        await this.#result(job, task);
        await this.#progress(job, 'task.completed', {
          taskId: task.id,
          attempts: task.attempts,
          httpStatus: task.httpStatus,
          artifacts: task.artifactDir,
        });
        await this.#notify(job, 'task.completed', {
          taskId: task.id,
          url: task.url,
          data: task.data,
          artifacts: task.artifactDir,
        });
        return;
      } catch (error) {
        lastError = error;
        task.lastError = String(error?.message ?? error);
        await this.#recordError(job, task, error);
        const retryable = !(error instanceof TaskRetryError) || error.retryable;
        const canRetry = attempt < spec.maxAttempts && retryable && this.#active(job, runId);
        if (error instanceof TaskRetryError && error.code === 'BROWSER') {
          await this.#restartBrowser();
        }
        await this.#progress(job, 'task.attempt-failed', {
          taskId: task.id,
          attempt,
          retryable,
          error: task.lastError,
        }).catch(() => {});
        if (!canRetry) break;
        const delay = this.#backoff(attempt, spec, error?.retryAfterMs);
        await this.#sleepUnlessStopped(job, runId, delay);
        if (!this.#active(job, runId)) {
          task.status = 'pending';
          return;
        }
      }
    }
    throw lastError ?? new Error('task failed');
  }

  async #recordError(job, task, error) {
    task.errors.push({
      at: now(),
      attempt: task.attempts,
      code: error?.code ?? null,
      status: error?.status ?? null,
      message: String(error?.message ?? error),
    });
    if (task.errors.length > 50) task.errors.splice(0, task.errors.length - 50);
    if (task.artifactDir) {
      try {
        await fs.mkdir(task.artifactDir, { recursive: true });
        await fs.writeFile(
          path.join(task.artifactDir, 'errors.json'),
          JSON.stringify({ taskId: task.id, url: task.url, errors: task.errors }, null, 2),
          'utf8',
        );
      } catch {
        /* error artifacts are best-effort */
      }
    }
  }

  async #sleepUnlessStopped(job, runId, ms) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && this.#active(job, runId)) {
      await sleep(Math.min(200, Math.max(0, deadline - Date.now())));
    }
  }

  #backoff(attempt, spec, retryAfterMs) {
    const backoff = spec.backoff;
    if (retryAfterMs) return clamp(retryAfterMs, 0, backoff.maxMs, backoff.baseMs);
    const base = backoff.baseMs * Math.pow(backoff.factor, Math.max(0, attempt - 1));
    const jitter = base * backoff.jitter * Math.random();
    return Math.min(backoff.maxMs, Math.round(base + jitter));
  }

  async #restartBrowser(profile) {
    if (this.restarting) return this.restarting;
    this.restarting = (async () => {
      await this.#progressSafe('browser.restart', {});
      try {
        await this.session.shutdown();
      } catch {
        /* Chrome may already be gone */
      }
      await sleep(300);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.session.ensure(profile, { createTab: false });
          return;
        } catch {
          await sleep(1000 * (attempt + 1));
        }
      }
      throw new Error('Chrome/CDP restart did not recover the browser');
    })().finally(() => {
      this.restarting = null;
    });
    return this.restarting;
  }

  async #progressSafe(event, data) {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        await this.#progress(job, event, data).catch(() => {});
        return;
      }
    }
  }

  async #ensureBrowser(profile) {
    try {
      await this.session.ensure(profile, { createTab: false });
    } catch (error) {
      await this.#restartBrowser(profile);
    }
  }

  async #tabFor(job, task, tabs, slot) {
    const profile = task.profile ?? job.spec.profile;
    await this.#ensureBrowser(profile);
    const profileKey = `${slot}Profile`;
    if (tabs[slot] && tabs[profileKey] !== profile) {
      await this.session.closeTab({ tabId: tabs[slot], reason: 'batch' }).catch(() => {});
      tabs[slot] = null;
    }
    if (tabs[slot]) {
      try {
        await this.session.getTab(tabs[slot]);
        return tabs[slot];
      } catch {
        tabs[slot] = null;
      }
    }
    const opened = await this.session.open({ newTab: true, profile });
    tabs[slot] = opened.tab.id;
    tabs[profileKey] = profile;
    return tabs[slot];
  }

  async #navigate(job, tabs, slot, task, url, runId) {
    const spec = job.spec;
    const hostname = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return '';
      }
    })();
    await this.limiter.acquire(hostname, spec.rateLimit);
    let tabId = await this.#tabFor(job, task, tabs, slot);
    let nav;
    try {
      nav = await this.session.navigate({ url, tabId, waitUntil: spec.waitUntil });
    } catch (error) {
      if (BROWSER_ERROR.test(String(error?.message ?? error))) {
        throw new TaskRetryError(`browser error: ${error?.message ?? error}`, { code: 'BROWSER' });
      }
      throw error;
    }
    if (nav?.error) {
      if (BROWSER_ERROR.test(nav.error)) throw new TaskRetryError(`browser error: ${nav.error}`, { code: 'BROWSER' });
      throw new TaskRetryError(`navigation error: ${nav.error}`, { code: 'NAVIGATION' });
    }
    if (spec.waitForSelector) {
      await this.session
        .wait({ tabId, selector: spec.waitForSelector, timeoutMs: this.config.defaultTimeoutMs })
        .catch(() => {});
    }
    if (spec.waitMs > 0) await this.#sleepUnlessStopped(job, runId, spec.waitMs);
    await this.#handleCaptcha(job, tabId);
    await this.#checkBlocked(job, tabId, nav);
    return { tabId, nav };
  }

  async #handleCaptcha(job, tabId) {
    const spec = job.spec;
    if (!spec.captcha.enabled) return;
    const detected = await this.session.captchaAction({ tabId, action: 'status' }).catch(() => null);
    if (!detected?.present) return;
    let current = detected;
    if (spec.captcha.action !== 'report' && detected.solvable) {
      await this.session
        .captchaAction({ tabId, action: 'solve', timeoutMs: spec.captcha.solveTimeoutMs })
        .catch(() => null);
      current = await this.session
        .captchaAction({ tabId, action: 'wait', timeoutMs: spec.captcha.waitMs })
        .catch(() => detected);
    }
    if (current?.present && !current?.solved) {
      throw new TaskRetryError(`captcha present (${current.type ?? 'unknown'})`, {
        code: 'CAPTCHA',
        status: 429,
        retryAfterMs: Math.max(2_000, spec.backoff.baseMs * 3),
      });
    }
  }

  async #checkBlocked(job, tabId, nav) {
    if (!job.spec.retryOnBlock) return;
    const tab = await this.session.getTab(tabId).catch(() => null);
    if (!tab) return;
    const status = Number(nav?.httpStatus ?? tab.status ?? 0);
    let text = '';
    try {
      text = await tab.page.evaluate(() => (document.body?.innerText ?? '').slice(0, 4_000));
    } catch {
      /* navigation may still be settling */
    }
    const title = await tab.page.title().catch(() => '');
    const blocked =
      (status === 429 && job.spec.retryOnBlock) ||
      ([403, 503].includes(status) && BLOCK_TEXT.test(`${title}\n${text}`)) ||
      BLOCK_TEXT.test(title);
    if (!blocked) return;
    if (job.spec.captcha.enabled) await this.#handleCaptcha(job, tabId);
    const retryHeader = tab.headers?.['retry-after'];
    let retryAfterMs = null;
    if (retryHeader) {
      const seconds = Number(retryHeader);
      if (Number.isFinite(seconds)) retryAfterMs = seconds * 1000;
      else {
        const date = Date.parse(retryHeader);
        if (Number.isFinite(date)) retryAfterMs = Math.max(0, date - Date.now());
      }
    }
    throw new TaskRetryError(`blocked or rate limited (HTTP ${status || '?'})`, {
      code: status === 429 ? 'RATE_LIMITED' : 'BLOCKED',
      status: status || null,
      retryAfterMs,
    });
  }

  async #attemptTask(job, task, runId, tabs, attemptDir) {
    const spec = job.spec;
    const page = await this.#navigate(job, tabs, 'page', task, task.url, runId);
    const schema = task.schema ?? spec.capture.schema;
    const llmFallback = task.llmFallback ?? spec.capture.llmFallback;
    let extraction = null;
    let data = null;
    let artifactDir = null;
    const artifactsOn = spec.artifacts.enabled;

    if (spec.scenario?.type === 'list-detail') {
      const scenario = spec.scenario;
      const result = await this.#runListDetail(job, task, runId, tabs, {
        startTabId: page.tabId,
        attemptDir,
        scenario,
        llmFallback,
        schema: scenario.details.schema ?? schema,
      });
      data = result.data;
      artifactDir = result.artifactDir;
      extraction = result.extract ?? null;
      return {
        data,
        extract: extraction,
        finalUrl: result.finalUrl,
        httpStatus: articleStatus(result, page.nav),
        artifactDir,
      };
    }

    if (artifactsOn) {
      const captured = await this.#capture(job, page.tabId, attemptDir, spec.artifacts, 'page');
      artifactDir = captured.directory;
    }
    if (schema) {
      extraction = await this.#extract(job, page.tabId, schema, llmFallback);
      data = extraction.data;
      if (artifactsOn && artifactDir) await this.#writeExtract(artifactDir, 'page', extraction);
    }
    return {
      data,
      extract: extraction,
      finalUrl: page.nav?.finalUrl ?? task.url,
      httpStatus: page.nav?.httpStatus ?? null,
      artifactDir,
    };
  }

  async #extract(job, tabId, schema, llmFallback) {
    const result = await this.session.extract({
      tabId,
      schema,
      llmFallback,
      mode: job.spec.capture.mode,
      save: false,
    });
    return result;
  }

  async #capture(job, tabId, dir, artifacts, label) {
    const target = path.join(dir, label);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const manifest = await this.session.scrape({
      tabId,
      save: true,
      directory: target,
      includeHtml: artifacts.html,
      includeDom: artifacts.dom,
      includeText: artifacts.text,
      includeMarkdown: artifacts.markdown,
      includeParse: artifacts.parse,
      includeImages: artifacts.images || artifacts.media,
      downloadImages: artifacts.media,
      includeFrames: artifacts.frames,
      includeNetwork: artifacts.network,
      includeNetworkBodies: artifacts.networkBodies,
      includeCookies: artifacts.cookies,
      includeScreenshot: artifacts.screenshot,
      fullPage: artifacts.fullPage,
      maxNetwork: artifacts.maxNetwork,
      waitMs: 0,
      waitForSelector: job.spec.waitForSelector,
    });
    const directory = manifest.directory;
    let xhrPath = null;
    try {
      const network = await this.session.network({
        tabId,
        limit: artifacts.maxNetwork,
        includeStatic: false,
        includeBodies: artifacts.networkBodies,
      });
      const requests = (network.requests ?? []).filter((item) => ['xhr', 'fetch'].includes(item.resourceType));
      xhrPath = path.join(directory, 'xhr.json');
      await fs.writeFile(
        xhrPath,
        JSON.stringify({ url: network.url, capturedAt: now(), requests }, null, 2),
        'utf8',
      );
    } catch {
      /* XHR capture is best-effort */
    }
    return { directory, files: { ...(manifest.files ?? {}), ...(xhrPath ? { 'xhr.json': xhrPath } : {}) } };
  }

  async #writeExtract(dir, label, extraction) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${label}.extract.json`),
      JSON.stringify(extraction, null, 2),
      'utf8',
    );
  }

  async #runListDetail(job, task, runId, tabs, options) {
    const { scenario, attemptDir, startTabId, llmFallback, schema } = options;
    const spec = job.spec;
    const list = scenario.list;
    if (!task.data || typeof task.data !== 'object' || !Array.isArray(task.data.candidates)) {
      task.data = { listUrl: task.url, pages: 0, candidates: [], candidateErrors: 0 };
    }
    const data = task.data;
    const collected = new Set(data.candidates.map((item) => item.url));
    const listTabId = startTabId;
    let pageNumber = 0;
    let currentUrl = task.url;
    let finalUrl = task.url;
    let httpStatus = null;
    const visitedPages = new Set();
    const maxPages = list.pagination?.maxPages ?? 1;
    while (pageNumber < maxPages) {
      if (!this.#active(job, runId)) {
        task.status = 'pending';
        return { data, artifactDir: task.artifactDir, finalUrl, httpStatus };
      }
      pageNumber += 1;
      visitedPages.add(currentUrl);
      const pageTabId = listTabId;
      if (spec.artifacts.enabled) {
        const captured = await this.#capture(job, pageTabId, attemptDir, spec.artifacts, `list-${pageNumber}`);
        task.artifactDir = captured.directory ?? task.artifactDir;
      }
      const candidates = await this.#collectCandidates(job, pageTabId, list);
      for (const candidate of candidates) {
        if (!this.#active(job, runId)) break;
        if (collected.has(candidate.url)) continue;
        if (data.candidates.length >= list.maxCandidates) break;
        collected.add(candidate.url);
        const entry = {
          url: candidate.url,
          text: candidate.text ?? null,
          listPage: currentUrl,
          status: 'pending',
          data: null,
          extract: null,
          error: null,
          artifactDir: null,
          finalUrl: null,
          httpStatus: null,
        };
        try {
          const detailTabId = await this.#tabFor(job, task, tabs, 'detail');
          const nav = await this.#navigateTo(job, tabs, 'detail', task, candidate.url, runId, detailTabId);
          entry.finalUrl = nav?.finalUrl ?? candidate.url;
          entry.httpStatus = nav?.httpStatus ?? null;
          if (spec.artifacts.enabled) {
            const detailArtifacts = { ...spec.artifacts, ...(scenario.details.artifacts ?? {}) };
            const captured = await this.#capture(
              job,
              detailTabId,
              attemptDir,
              detailArtifacts,
              `detail-${String(data.candidates.length + 1).padStart(4, '0')}`,
            );
            entry.artifactDir = captured.directory;
          }
          if (schema) {
            entry.extract = await this.#extract(job, detailTabId, schema, llmFallback);
            entry.data = entry.extract.data;
            if (spec.artifacts.enabled && entry.artifactDir) {
              await this.#writeExtract(entry.artifactDir, 'detail', entry.extract);
            }
          }
          entry.status = 'completed';
        } catch (error) {
          entry.status = 'failed';
          entry.error = String(error?.message ?? error);
          data.candidateErrors = (data.candidateErrors ?? 0) + 1;
          await this.#recordError(job, task, error);
        }
        data.candidates.push(entry);
        data.pages = pageNumber;
        // Checkpoint after each candidate so a stop/restart keeps the work.
        await this.#saveJob(job);
        await this.#progress(job, 'task.candidate', {
          taskId: task.id,
          url: candidate.url,
          status: entry.status,
          error: entry.error,
        });
      }
      if (!list.pagination || data.candidates.length >= list.maxCandidates) break;
      if (pageNumber >= maxPages) break;
      const next = await this.#nextPage(job, listTabId, list.pagination, currentUrl, runId);
      if (!next || visitedPages.has(next)) break;
      currentUrl = next;
      if (list.pagination.delayMs > 0) await this.#sleepUnlessStopped(job, runId, list.pagination.delayMs);
    }
    finalUrl = currentUrl;
    task.artifactDir = task.artifactDir ?? (spec.artifacts.enabled ? path.join(attemptDir, 'list-1') : null);
    await this.#saveJob(job);
    return { data, artifactDir: task.artifactDir, finalUrl, httpStatus };
  }

  async #navigateTo(job, tabs, slot, task, url, runId, explicitTabId) {
    if (explicitTabId) {
      await this.limiter.acquire((() => {
        try { return new URL(url).hostname; } catch { return ''; }
      })(), job.spec.rateLimit);
      let nav;
      try {
        nav = await this.session.navigate({ url, tabId: explicitTabId, waitUntil: job.spec.waitUntil });
      } catch (error) {
        if (BROWSER_ERROR.test(String(error?.message ?? error))) {
          throw new TaskRetryError(`browser error: ${error?.message ?? error}`, { code: 'BROWSER' });
        }
        throw error;
      }
      if (nav?.error) {
        throw new TaskRetryError(`navigation error: ${nav.error}`, {
          code: BROWSER_ERROR.test(nav.error) ? 'BROWSER' : 'NAVIGATION',
        });
      }
      if (job.spec.waitForSelector) {
        await this.session
          .wait({ tabId: explicitTabId, selector: job.spec.waitForSelector, timeoutMs: this.config.defaultTimeoutMs })
          .catch(() => {});
      }
      if (job.spec.waitMs > 0) await this.#sleepUnlessStopped(job, runId, job.spec.waitMs);
      await this.#handleCaptcha(job, explicitTabId);
      await this.#checkBlocked(job, explicitTabId, nav);
      return nav;
    }
    const navigated = await this.#navigate(job, tabs, slot, task, url, runId);
    return navigated.nav;
  }

  async #collectCandidates(job, tabId, list) {
    const tab = await this.session.getTab(tabId);
    const raw = await tab.page.evaluate(
      ({ selector, hrefAttribute, textSelector }) => {
        const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
        const result = [];
        for (const element of document.querySelectorAll(selector)) {
          let href = element.getAttribute(hrefAttribute);
          if (!href && element.tagName === 'A') href = element.href;
          if (!href) continue;
          let url;
          try {
            url = new URL(href, location.href).href;
          } catch {
            continue;
          }
          if (!/^https?:/i.test(url)) continue;
          const textSource = textSelector ? element.querySelector(textSelector) ?? element : element;
          const text = clean(textSource.innerText ?? textSource.textContent).slice(0, 500);
          result.push({ url, text });
        }
        return result;
      },
      { selector: list.candidateSelector, hrefAttribute: list.hrefAttribute, textSelector: list.textSelector },
    );
    const filter = list.filter ?? {};
    let textRegex = null;
    let urlRegex = null;
    let excludeRegex = null;
    try { if (filter.textMatches) textRegex = new RegExp(filter.textMatches, 'i'); } catch { /* ignore invalid regex */ }
    try { if (filter.urlMatches) urlRegex = new RegExp(filter.urlMatches, 'i'); } catch { /* ignore invalid regex */ }
    try { if (filter.excludeText || filter.excludeUrl) excludeRegex = new RegExp(filter.excludeText ?? filter.excludeUrl, 'i'); } catch { /* ignore */ }
    const seen = new Set();
    const candidates = [];
    for (const item of raw) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      if (textRegex && !textRegex.test(item.text)) continue;
      if (urlRegex && !urlRegex.test(item.url)) continue;
      if (excludeRegex && excludeRegex.test(`${item.text} ${item.url}`)) continue;
      if (filter.minTextLength && item.text.length < filter.minTextLength) continue;
      candidates.push(item);
      if (candidates.length >= list.maxCandidates) break;
    }
    return candidates;
  }

  async #nextPage(job, tabId, pagination, currentUrl, runId) {
    const tab = await this.session.getTab(tabId);
    const handle = await tab.page
      .evaluate((selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const disabled =
          element.disabled ||
          element.getAttribute('aria-disabled') === 'true' ||
          /\bdisabled\b/i.test(element.className ?? '');
        if (disabled) return null;
        const anchor = element.tagName === 'A' ? element : element.closest('a[href]');
        return anchor?.href ? { href: anchor.href } : { href: null };
      }, pagination.nextSelector)
      .catch(() => null);
    if (!handle) return null;
    if (handle.href) {
      if (handle.href === currentUrl) return null;
      await this.#navigateTo(job, {}, 'page', { url: handle.href }, handle.href, job.runId, tabId);
      return handle.href;
    }
    const clicked = await this.session
      .click({ tabId, selector: pagination.nextSelector, direct: true })
      .catch(() => null);
    if (!clicked) return null;
    await sleep(Math.max(200, pagination.delayMs));
    const after = await this.session.getTab(tabId);
    const url = after.page.url();
    if (!url || url === currentUrl || !/^https?:/i.test(url)) return null;
    return url;
  }

  async #notify(job, event, data) {
    const hook = job.spec.webhook;
    if (!hook) return;
    if (!hook.events.includes(event) && !hook.events.includes('*')) return;
    const body = {
      event,
      jobId: job.id,
      jobStatus: job.status,
      at: now(),
      ...data,
      export: {
        json: `http://${this.config.host}:${this.config.port}/v1/jobs/${encodeURIComponent(job.id)}/export?format=json`,
        csv: `http://${this.config.host}:${this.config.port}/v1/jobs/${encodeURIComponent(job.id)}/export?format=csv`,
      },
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(hook.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(hook.secret ? { 'x-aibrowser-signature': hook.secret } : {}),
            ...hook.headers,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(hook.timeoutMs),
        });
        if (res.ok) return;
        if (attempt === 3) throw new Error(`webhook responded with HTTP ${res.status}`);
      } catch (error) {
        if (attempt === 3) {
          job.webhookErrors.push({ at: now(), event, error: String(error?.message ?? error) });
          if (job.webhookErrors.length > 20) job.webhookErrors.shift();
          await this.#saveJob(job).catch(() => {});
        } else {
          await sleep(500 * attempt);
        }
      }
    }
  }
}

function articleStatus(result, nav) {
  return result?.httpStatus ?? nav?.httpStatus ?? null;
}
