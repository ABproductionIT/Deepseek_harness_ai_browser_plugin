/**
 * Multi-profile regression test.
 *
 * Six browser profiles must be able to hold six independent sessions at the
 * same time. A Django-style HttpOnly session cookie is set per profile, and the
 * test verifies that tabs, the live panel, batch jobs, and resume keep the
 * cookie of each task's profile.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

const close = (server) => new Promise((resolve) => server.close(() => resolve()));

const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const cookie = String(req.headers.cookie ?? '');
  const found = cookie.match(/(?:^|;\s*)sessionid=([^;]+)/);
  const session = found ? decodeURIComponent(found[1]) : '';
  const html = (body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Multi-profile</title></head><body>${body}</body></html>`);
  };
  if (url.pathname === '/login') {
    const user = url.searchParams.get('user') ?? 'none';
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'set-cookie': `sessionid=${encodeURIComponent(user)}; Path=/; HttpOnly`,
    });
    res.end(`<!doctype html><html><head><title>Login ${user}</title></head><body><h1 id="user">${user}</h1></body></html>`);
    return;
  }
  if (url.pathname === '/whoami') {
    const delay = Number(url.searchParams.get('delay') || '0');
    const send = () => html(`<h1 id="user">${session || 'anonymous'}</h1>`);
    if (delay > 0) setTimeout(send, delay);
    else send();
    return;
  }
  html('<h1 id="user">home</h1>');
});
const sitePort = await new Promise((resolve) => site.listen(0, '127.0.0.1', () => resolve(site.address().port)));
const siteBase = `http://127.0.0.1:${sitePort}`;

const port = 20_500 + Math.floor(Math.random() * 400);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aibrowser-multiprofile-'));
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
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let browserLog = '';
browserd.stdout.on('data', (chunk) => (browserLog += chunk));
browserd.stderr.on('data', (chunk) => (browserLog += chunk));

const api = async (method, pathname, body) => {
  const res = await fetch(base + pathname, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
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

const profiles = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];
const schema = { user: { selector: '#user' } };
let panelBrowser;

try {
  await waitFor(async () => (await fetch(`${base}/healthz`)).ok, 30_000, 'browserd health');

  // Two profiles must not share cookies.
  const opened = await Promise.all(
    profiles.map((profile) =>
      api('POST', '/v1/open', {
        url: `${siteBase}/login?user=${profile}`,
        profile,
        newTab: true,
      }),
    ),
  );
  assert.deepEqual(opened.map((item) => item.tab.profile), profiles);

  // Each profile starts with about:blank. Remove those startup tabs so the
  // panel shows exactly the six profile tabs.
  const withBlank = await api('GET', '/v1/tabs');
  for (const tab of withBlank) {
    if (tab.profile && profiles.includes(tab.profile) && tab.url === 'about:blank') {
      await api('POST', '/v1/close', { tabId: tab.id });
    }
  }

  const loginTabs = (await api('GET', '/v1/tabs')).filter((tab) => tab.url.includes('/login'));
  assert.equal(loginTabs.length, 6, 'six profile tabs');
  assert.deepEqual(new Set(loginTabs.map((tab) => tab.profile)), new Set(profiles));
  const tabFor = new Map(loginTabs.map((tab) => [tab.profile, tab.id]));
  for (const profile of profiles) {
    await api('POST', '/v1/navigate', { tabId: tabFor.get(profile), url: `${siteBase}/whoami` });
    const value = await api('POST', '/v1/eval', {
      tabId: tabFor.get(profile),
      script: "document.querySelector('#user')?.textContent",
    });
    assert.equal(value.result, profile, `tab ${profile} must keep its own session`);
  }

  // The live panel labels each tab with its profile.
  panelBrowser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox'],
  });
  const panel = await panelBrowser.newPage();
  await panel.goto(`${base}/live`, { waitUntil: 'domcontentloaded' });
  await waitFor(
    async () => (await panel.locator('#grid .tile').count()) === 6,
    20_000,
    'six profile tabs in the panel',
  );
  const labels = await panel.locator('#grid .tile-profile:not([hidden])').allTextContents();
  assert.deepEqual(new Set(labels.map((label) => label.replace(/^@/, ''))), new Set(profiles));
  await panelBrowser.close();
  panelBrowser = null;

  // Saved tab sessions keep the profile of each tab.
  const saved = await api('POST', '/v1/sessions', { action: 'save', name: 'six-users' });
  assert.deepEqual(
    new Set(saved.saved.tabs.map((tab) => tab.profile)),
    new Set(profiles),
    'saved tabs keep their profiles',
  );

  // A batch job can run tasks in different profiles concurrently.
  const job = await api('POST', '/v1/jobs', {
    name: 'multi-profile-batch',
    tasks: profiles.map((profile) => ({
      id: profile,
      url: `${siteBase}/whoami`,
      profile,
    })),
    concurrency: 6,
    schema,
    waitMs: 0,
    rateLimit: { defaultRps: 100 },
    artifacts: { enabled: false },
    maxAttempts: 1,
  });
  const done = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${job.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    90_000,
    'multi-profile batch completion',
  );
  assert.equal(done.status, 'completed', JSON.stringify(done.tasks?.map((task) => task.error)));
  for (const task of done.tasks) {
    assert.equal(task.profile, task.id, 'task profile is stored');
    assert.equal(task.data.user, task.id, `task ${task.id} used the wrong session`);
  }

  // A job-level profile is the default for tasks that do not set one.
  const defaulted = await api('POST', '/v1/jobs', {
    name: 'multi-profile-default',
    urls: [`${siteBase}/whoami`],
    profile: 'u2',
    concurrency: 1,
    schema,
    waitMs: 0,
    rateLimit: { defaultRps: 100 },
    artifacts: { enabled: false },
    maxAttempts: 1,
  });
  const defaultedDone = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${defaulted.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    60_000,
    'job-level profile completion',
  );
  assert.equal(defaultedDone.status, 'completed', JSON.stringify(defaultedDone.tasks?.map((task) => task.error)));
  assert.equal(defaultedDone.tasks[0].profile, 'u2');
  assert.equal(defaultedDone.tasks[0].data.user, 'u2');

  // Resume must keep each task in its original profile.
  const resumeJob = await api('POST', '/v1/jobs', {
    name: 'multi-profile-resume',
    tasks: profiles.flatMap((profile) => [
      { id: `${profile}-a`, url: `${siteBase}/whoami?delay=2000&task=${profile}-a`, profile },
      { id: `${profile}-b`, url: `${siteBase}/whoami?delay=2000&task=${profile}-b`, profile },
    ]),
    concurrency: 6,
    schema,
    waitMs: 0,
    rateLimit: { defaultRps: 100 },
    artifacts: { enabled: false },
    maxAttempts: 1,
  });
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${resumeJob.id}?tasks=1`);
      return status.tasks.filter((task) => task.status === 'running').length === 6;
    },
    20_000,
    'six profile workers at creation',
  );
  const stopped = await api('POST', `/v1/jobs/${resumeJob.id}/stop`, { timeoutMs: 10_000 });
  assert.equal(stopped.status, 'stopped');
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${resumeJob.id}?tasks=1`);
      return status.status === 'stopped' && status.tasks.filter((task) => task.status === 'pending').length >= 6;
    },
    15_000,
    'pending profile tasks after stop',
  );
  const resumed = await api('POST', `/v1/jobs/${resumeJob.id}/resume`, { concurrency: 6 });
  assert.equal(resumed.spec.concurrency, 6);
  await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${resumeJob.id}?tasks=1`);
      return status.status === 'running' && status.tasks.filter((task) => task.status === 'running').length === 6;
    },
    20_000,
    'six profile workers after resume',
  );
  const resumedDone = await waitFor(
    async () => {
      const status = await api('GET', `/v1/jobs/${resumeJob.id}?tasks=1`);
      return ['completed', 'failed'].includes(status.status) ? status : null;
    },
    90_000,
    'multi-profile resume completion',
  );
  assert.equal(resumedDone.status, 'completed', JSON.stringify(resumedDone.tasks?.map((task) => task.error)));
  for (const task of resumedDone.tasks) {
    assert.equal(task.profile, task.id.slice(0, -2), 'resumed task profile is stored');
    assert.equal(task.data.user, task.profile, `resumed task ${task.id} used the wrong session`);
  }

  console.log('MULTI-PROFILE TEST PASSED');
} finally {
  try {
    await panelBrowser?.close();
  } catch {}
  try {
    await api('POST', '/v1/shutdown', {});
  } catch {}
  await sleep(1000);
  browserd.kill('SIGTERM');
  await sleep(500);
  browserd.kill('SIGKILL');
  await close(site);
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  if (process.exitCode && process.exitCode !== 0) {
    console.error(browserLog.slice(-4_000));
  }
}
