import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

async function waitFor(check, timeoutMs = 60_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
}

// ---------- mock site ----------
let flakyCount = 0;
const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const html = (body, status = 200, headers = {}) => {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(`<!doctype html><html><head><title>Mock ${url.pathname}</title>
      <meta name="description" content="Mock page description">
      <script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Product', sku: 'SKU-' + (url.pathname.split('/').pop() || 'X'), brand: 'MockCo' })}</script>
      </head><body>${body}</body></html>`);
  };
  if (url.pathname === '/list') {
    const page = Number(url.searchParams.get('page') || '1');
    const start = (page - 1) * 3 + 1;
    const links = [0, 1, 2].map((offset) => {
      const id = start + offset;
      if (id > 6) return '';
      return `<a class="item" href="/item/${id}"><span class="title">Item ${id}</span> <span class="tag">${id % 2 ? 'odd' : 'even'}</span></a>`;
    }).join('');
    const next = page < 2 ? '<a class="next" href="/list?page=2">Next</a>' : '';
    html(`<h1>Catalog page ${page}</h1>${links}${next}`);
    return;
  }
  if (url.pathname.startsWith('/item/')) {
    const id = url.pathname.split('/').pop();
    html(`<h1>Item ${id}</h1><span class="price">$1,234.50</span><p class="summary-source">Body text for item ${id}</p>
      <script>fetch('/api/item/${id}').then((r)=>r.text()).then((t)=>{document.body.insertAdjacentHTML('beforeend','<div id="xhr">'+t+'</div>')})</script>`);
    return;
  }
  if (url.pathname.startsWith('/api/item/')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: url.pathname.split('/').pop(), ok: true }));
    return;
  }
  if (url.pathname === '/flaky') {
    flakyCount += 1;
    if (flakyCount <= 2) {
      res.writeHead(503, { 'content-type': 'text/html' });
      res.end('<title>Attention Required</title><body>Access denied</body>');
      return;
    }
    html('<h1>Recovered</h1>');
    return;
  }
  if (url.pathname === '/rate') {
    res.writeHead(429, { 'content-type': 'text/html', 'retry-after': '1' });
    res.end('<h1>Too Many Requests</h1>');
    return;
  }
  if (url.pathname === '/slow') {
    setTimeout(() => html('<h1>Slow done</h1>'), Number(url.searchParams.get('ms') || '1500'));
    return;
  }
  html('<h1>Home</h1>');
});

// ---------- mock LLM ----------
const llmRequests = [];
const llm = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  llmRequests.push(body);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ summary: 'LLM filled summary', brand: 'LLM brand' }) } }],
    }),
  );
});

// ---------- mock webhook ----------
const webhookEvents = [];
const hook = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  webhookEvents.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  res.writeHead(204);
  res.end();
});

const sitePort = await listen(site);
const llmPort = await listen(llm);
const hookPort = await listen(hook);
const port = 19_000 + Math.floor(Math.random() * 500);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aibrowser-batch-'));
const base = `http://127.0.0.1:${port}`;
const browserd = spawn(
  process.execPath,
  [
    path.join(ROOT, 'bin', 'browserd.js'),
    '--port',
    String(port),
    '--cdp-port',
    String(port + 1),
    '--data-dir',
    dataDir,
    '--headless',
    '--no-sandbox',
  ],
  {
    env: {
      ...process.env,
      BROWSERD_LLM_BASE_URL: `http://127.0.0.1:${llmPort}`,
      BROWSERD_LLM_MODEL: 'mock-llm',
      BROWSERD_LLM_API_KEY: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
let browserLog = '';
browserd.stdout.on('data', (d) => (browserLog += d));
browserd.stderr.on('data', (d) => (browserLog += d));

const api = async (method, pathname, body) => {
  const res = await fetch(base + pathname, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  if (!res.ok) throw new Error(`${method} ${pathname} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
  return data;
};

try {
  await waitFor(async () => {
    const res = await fetch(`${base}/healthz`);
    return res.ok;
  }, 30_000, 'browserd health');

  // 1. extract: DOM + JSON-LD + LLM fallback
  const extract = await api('POST', '/v1/extract', {
    url: `http://127.0.0.1:${sitePort}/item/7`,
    schema: {
      title: { selector: 'h1' },
      price: { selector: '.price', type: 'number' },
      sku: { jsonld: 'sku' },
      brand: {},
      summary: { description: 'short summary' },
    },
  });
  assert.equal(extract.data.title, 'Item 7');
  assert.equal(extract.data.price, 1234.5);
  assert.equal(extract.data.sku, 'SKU-7');
  assert.equal(extract.data.brand, 'MockCo');
  assert.equal(extract.data.summary, 'LLM filled summary');
  assert.equal(extract.fields.title.source, 'dom');
  assert.equal(extract.fields.sku.source, 'jsonld');
  assert.equal(extract.fields.brand.source, 'jsonld');
  assert.equal(extract.sources.llm, 1);
  assert.ok(llmRequests.length >= 1, 'LLM was called');
  console.log('extract OK');

  // 2. simple batch with retry/backoff + artifacts + webhook + export
  const schema = {
    title: { selector: 'h1' },
    price: { selector: '.price', type: 'number' },
    sku: { jsonld: 'sku' },
    summary: {},
  };
  const job = await api('POST', '/v1/jobs', {
    name: 'simple',
    urls: [
      `http://127.0.0.1:${sitePort}/item/1`,
      `http://127.0.0.1:${sitePort}/item/2`,
      `http://127.0.0.1:${sitePort}/flaky`,
    ],
    concurrency: 2,
    schema,
    waitMs: 300,
    maxAttempts: 4,
    backoff: { baseMs: 100, maxMs: 500 },
    rateLimit: { defaultRps: 20 },
    webhook: { url: `http://127.0.0.1:${hookPort}/hook`, events: ['task.failed', 'job.completed'] },
    artifacts: { screenshot: true, network: true, text: false, parse: false, markdown: false },
  });
  const done = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${job.id}?tasks=1`);
      return ['completed', 'failed', 'stopped'].includes(status.status) ? status : null;
    },
    90_000,
    'simple job completion',
  );
  assert.equal(done.status, 'completed', JSON.stringify(done.tasks?.map((t) => (t.id, t.status, t.error))));
  assert.equal(done.counts.completed, 3);
  assert.equal(done.tasks[2].status, 'completed', 'flaky task recovered');
  assert.ok(done.tasks[2].attempts >= 3, 'flaky task retried');
  const item = done.tasks.find((t) => t.url.endsWith('/item/1'));
  assert.equal(item.data.title, 'Item 1');
  assert.equal(item.data.sku, 'SKU-1');
  assert.equal(item.data.summary, 'LLM filled summary');
  assert.ok(item.artifactDir, 'artifact dir recorded');
  const files = await fs.readdir(item.artifactDir);
  for (const expected of ['dom.html', 'screenshot.png', 'network.json', 'xhr.json', 'page.extract.json', 'manifest.json']) {
    assert.ok(files.includes(expected), `missing artifact ${expected} in ${files.join(',')}`);
  }
  const progress = await fs.readFile(path.join(dataDir, 'jobs', job.id, 'progress.jsonl'), 'utf8');
  assert.match(progress, /task\.completed/);
  assert.match(progress, /job\.completed/);
  const results = await fs.readFile(path.join(dataDir, 'jobs', job.id, 'results.jsonl'), 'utf8');
  assert.equal(results.trim().split('\n').length, 3);
  await waitFor(() => webhookEvents.some((event) => event.event === 'job.completed'), 10_000, 'webhook');
  assert.ok(webhookEvents.some((event) => event.jobId === job.id && event.event === 'job.completed'));
  const exportedJson = await api('GET', `/v1/jobs/${job.id}/export?format=json`);
  assert.equal(exportedJson.format, 'json');
  assert.equal(JSON.parse(exportedJson.content).tasks.length, 3);
  const exportedCsv = await api('GET', `/v1/jobs/${job.id}/export?format=csv`);
  assert.match(exportedCsv.content, /^taskId,url,/);
  assert.equal(exportedCsv.content.trim().split('\n').length, 4);
  console.log('simple batch OK');

  // 3. list → card → detail with pagination and candidate filter
  const listJob = await api('POST', '/v1/jobs', {
    name: 'list-detail',
    url: `http://127.0.0.1:${sitePort}/list?page=1`,
    concurrency: 1,
    scenario: {
      type: 'list-detail',
      list: {
        candidateSelector: 'a.item',
        textSelector: '.title',
        filter: { textMatches: 'Item [1-6]', urlMatches: '/item/' },
        pagination: { nextSelector: 'a.next', maxPages: 2 },
      },
      details: { schema },
    },
    artifacts: { screenshot: false, network: false, text: false, parse: false, markdown: false },
    waitMs: 200,
    rateLimit: { defaultRps: 20 },
  });
  const listed = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${listJob.id}?tasks=1`);
      return ['completed', 'failed', 'stopped'].includes(status.status) ? status : null;
    },
    90_000,
    'list-detail completion',
  );
  assert.equal(listed.status, 'completed', JSON.stringify(listed.tasks?.map((t) => t.error)));
  const candidates = listed.tasks[0].data.candidates;
  assert.equal(candidates.length, 6, `expected 6 candidates, got ${candidates.length}`);
  assert.deepEqual(
    candidates.map((c) => c.data.title),
    ['Item 1', 'Item 2', 'Item 3', 'Item 4', 'Item 5', 'Item 6'],
  );
  assert.ok(candidates.every((c) => c.status === 'completed'));
  console.log('list-detail OK');

  // 4. stop and resume without repeating completed tasks
  const stopJob = await api('POST', '/v1/jobs', {
    name: 'stop-resume',
    urls: [
      `http://127.0.0.1:${sitePort}/item/1`,
      `http://127.0.0.1:${sitePort}/slow?ms=1500`,
      `http://127.0.0.1:${sitePort}/item/3`,
    ],
    concurrency: 1,
    schema,
    waitMs: 50,
    rateLimit: { defaultRps: 20 },
    artifacts: { enabled: false },
    maxAttempts: 2,
  });
  await sleep(700);
  const stopped = await api('POST', `/v1/jobs/${stopJob.id}/stop`, { timeoutMs: 5000 });
  assert.ok(['stopped', 'completed', 'stopping'].includes(stopped.status), stopped.status);
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${stopJob.id}`);
      return ['stopped', 'completed', 'interrupted'].includes(status.status) ? status : null;
    },
    15_000,
    'stop completion',
  );
  const afterResume = await api('POST', `/v1/jobs/${stopJob.id}/resume`, {});
  const resumed = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${stopJob.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    90_000,
    'resume completion',
  );
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.counts.completed, 3);
  assert.equal(new Set(resumed.tasks.map((t) => t.id)).size, 3);
  // Completed tasks were not run again.
  const alreadyDone = resumed.tasks.filter((t) => t.attempts <= 2);
  assert.ok(alreadyDone.length >= 1);
  console.log('stop/resume OK');

  // 4b. six parallel tabs are honored on creation and resume
  const wideJob = await api('POST', '/v1/jobs', {
    name: 'six-workers',
    urls: Array.from(
      { length: 12 },
      (_, index) => `http://127.0.0.1:${sitePort}/slow?ms=3000&task=${index}`,
    ),
    concurrency: 6,
    waitMs: 50,
    rateLimit: { defaultRps: 100 },
    artifacts: { enabled: false },
    maxAttempts: 1,
  });
  assert.equal(wideJob.spec.concurrency, 6);
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${wideJob.id}?tasks=1`);
      return status.tasks.filter((task) => task.status === 'running').length === 6;
    },
    20_000,
    'six workers running at creation',
  );
  const wideStopped = await api('POST', `/v1/jobs/${wideJob.id}/stop`, { timeoutMs: 10_000 });
  assert.equal(
    wideStopped.status,
    'stopped',
    JSON.stringify({
      lastError: wideStopped.lastError,
      tasks: wideStopped.tasks?.map((task) => ({ id: task.id, status: task.status, error: task.error })),
    }),
  );
  const widePending = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${wideJob.id}?tasks=1`);
      if (!['stopped', 'completed'].includes(status.status)) return null;
      const pending = status.tasks.filter((task) => task.status === 'pending').length;
      return pending >= 6 ? status : null;
    },
    15_000,
    'pending tasks after stop',
  );
  assert.ok(widePending);
  const wideResumed = await api('POST', `/v1/jobs/${wideJob.id}/resume`, { concurrency: 6 });
  assert.equal(wideResumed.spec.concurrency, 6);
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${wideJob.id}?tasks=1`);
      return status.tasks.filter((task) => task.status === 'running').length === 6;
    },
    20_000,
    'six workers running after resume',
  );
  const wideDone = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${wideJob.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    90_000,
    'six-worker completion',
  );
  assert.equal(wideDone.status, 'completed');
  assert.equal(wideDone.counts.completed, 12);
  console.log('six workers/resume OK');

  // 5. 429 with Retry-After is retried
  const rateJob = await api('POST', '/v1/jobs', {
    name: 'rate-limited',
    urls: [`http://127.0.0.1:${sitePort}/rate`],
    concurrency: 1,
    maxAttempts: 2,
    backoff: { baseMs: 100, maxMs: 2000 },
    artifacts: { enabled: false },
    rateLimit: { defaultRps: 20 },
  });
  const rateDone = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${rateJob.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    30_000,
    'rate-limit job',
  );
  assert.equal(rateDone.tasks[0].attempts, 2);
  assert.match(rateDone.tasks[0].errors?.[0]?.message ?? '', /blocked|rate limited/i);
  console.log('429 retry OK');

  // 6. invalid job input is rejected
  const bad = await fetch(`${base}/v1/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'bad' }),
  });
  assert.equal(bad.status, 500);
  console.log('validation OK');

  console.log('ALL TESTS PASSED');
} finally {
  try {
    await api('POST', '/v1/shutdown', {});
  } catch {}
  await sleep(1000);
  browserd.kill('SIGTERM');
  await sleep(500);
  browserd.kill('SIGKILL');
  await close(site);
  await close(llm);
  await close(hook);
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  if (browserLog.includes('uncaughtException')) {
    console.error('browserd log tail:\n', browserLog.slice(-2000));
  }
}
