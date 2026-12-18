/**
 * Panel UI test: up to 6 tab thumbnails in the top half, the last 500 console
 * logs in the bottom half, a visible address bar, and no extra top-bar buttons.
 *
 * The browserd service is started on a random port with a fresh data directory.
 * A separate headless Chrome loads /live, so the panel itself is not counted as
 * one of the tabs it displays.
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

async function waitFor(check, timeoutMs = 30_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
}

const site = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const id = url.pathname.split('/').pop();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><title>Page ${id}</title><h1>Page ${id}</h1>
    <script>console.log('page ${id} ready');</script>`);
});
const sitePort = await new Promise((resolve) => site.listen(0, '127.0.0.1', () => resolve(site.address().port)));

const port = 19_500 + Math.floor(Math.random() * 400);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aibrowser-panel-'));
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
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};

let browser;
try {
  await waitFor(async () => (await fetch(`${base}/healthz`)).ok, 30_000, 'browserd health');

  const opened = [];
  for (let index = 1; index <= 6; index += 1) {
    const result = await api('POST', '/v1/open', { url: `http://127.0.0.1:${sitePort}/page-${index}`, newTab: true });
    opened.push(result.tab.id);
  }
  await api('POST', '/v1/select', { tabId: opened[1] });

  await waitFor(async () => {
    const consoleValue = await api('GET', '/v1/console?all=1&limit=500');
    const ids = new Set(consoleValue.entries.map((entry) => entry.tabId));
    return opened.every((id) => ids.has(id));
  }, 20_000, 'console entries from all six tabs');

  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage({ viewport: { width: 430, height: 920 } });
  await page.goto(`${base}/live`, { waitUntil: 'domcontentloaded' });

  await waitFor(async () => (await page.locator('#grid .tile').count()) === 6, 20_000, 'six tabs in the grid');

  const gridBox = await page.locator('#gridWrap').boundingBox();
  const logBox = await page.locator('#logWrap').boundingBox();
  assert.ok(gridBox && logBox, 'both halves have a box');
  assert.ok(gridBox.y < logBox.y, 'tab grid is above the log area');
  assert.ok(Math.abs(gridBox.height - logBox.height) <= 4, `halves must be equal: ${gridBox.height} vs ${logBox.height}`);
  assert.ok(Math.abs(gridBox.y + gridBox.height - logBox.y) <= 2, 'grid and logs meet in the middle');
  const fits = await page.evaluate(() => {
    const element = document.getElementById('gridWrap');
    return element.scrollHeight <= element.clientHeight + 2;
  });
  assert.ok(fits, 'all six tiles fit in the top half');

  const address = await page.locator('#url').inputValue();
  assert.match(address, /\/page-2$/, 'address bar shows the active tab URL');
  assert.equal(await page.locator('.bar button').count(), 1, 'the top bar has only the optional control button');
  assert.equal(await page.locator('#controlBtn').count(), 1);

  await waitFor(async () => (await page.locator('#logs .log-line').count()) >= 6, 15_000, 'six console log lines');
  await waitFor(async () => {
    const labels = await page.locator('#logs .log-tab').allTextContents();
    return ['#1', '#2', '#3', '#4', '#5', '#6'].every((label) => labels.includes(label));
  }, 10_000, 'logs labelled by tab number');

  // Agent-authored log lines use the same tab-labelled log area.
  await api('POST', '/v1/log', {
    tabId: opened[0],
    message: 'FOUND: example item',
    level: 'success',
    data: { count: 3 },
  });
  await waitFor(async () => /FOUND: example item/.test((await page.locator('#logs .log-line').last().textContent()) || ''), 10_000, 'agent log line');
  const agentLine = await page.locator('#logs .log-line').last().textContent();
  assert.match(agentLine, /#1/);
  assert.match(agentLine, /agent\/success/);
  assert.match(agentLine, /"count":3/);
  const activeAfterLog = (await api('GET', '/v1/tabs')).find((tab) => tab.active)?.id;
  assert.equal(activeAfterLog, opened[1], 'writing a log does not change the active tab');
  await waitFor(
    async () => page.evaluate(() => [...document.querySelectorAll('#grid .tile img')].every((img) => img.naturalWidth > 0)),
    20_000,
    'tile screenshots loaded',
  );
  if (process.env.PANEL_SHOT) await page.screenshot({ path: process.env.PANEL_SHOT });

  // Screenshot, console, and tabs polling must not change the active tab.
  await sleep(2500);
  const tabsAfterPolling = await api('GET', '/v1/tabs');
  assert.equal(tabsAfterPolling.find((tab) => tab.active)?.id, opened[1], 'panel polling keeps the active tab');

  // Select another tab by its header: address bar and server active tab follow.
  await page.locator('#grid .tile').nth(2).locator('.tile-head').click();
  await waitFor(async () => /\/page-3$/.test(await page.locator('#url').inputValue()), 5000, 'address bar after selecting tab 3');
  const tabsAfterClick = await api('GET', '/v1/tabs');
  assert.equal(tabsAfterClick.find((tab) => tab.active)?.id, opened[2], 'tab header selects the server tab');

  // More than 500 entries must leave exactly the latest 500 in the bottom half.
  await api('POST', '/v1/eval', {
    tabId: opened[0],
    script: "(() => { for (let i = 0; i < 620; i += 1) console.log('spam ' + i); return 'ok'; })()",
  });
  await waitFor(async () => (await page.locator('#logCount').textContent()) === '500 / 500', 20_000, '500-log cap');
  await waitFor(async () => /spam 619/.test((await page.locator('#logs .log-line').last().textContent()) || ''), 20_000, 'latest spam log');
  assert.equal(await page.locator('#logs .log-line').count(), 500);
  const lastLog = await page.locator('#logs .log-line').last().textContent();
  assert.match(lastLog, /spam 619/);
  assert.match(lastLog, /#1/);
  assert.equal(await page.locator('#grid .tile').count(), 6);

  // A seventh tab is not shown as a seventh tile; the panel caps the grid at six.
  const totalBefore = (await api('GET', '/v1/tabs')).length;
  await api('POST', '/v1/open', { url: `http://127.0.0.1:${sitePort}/page-7`, newTab: true });
  await waitFor(
    async () => (await page.locator('#status').textContent()).includes(`6 of ${totalBefore + 1} tabs`),
    15_000,
    '6 of N status',
  );
  assert.equal(await page.locator('#grid .tile').count(), 6);

  // Manual control: the user can close a tab, and the agent can see the reason.
  await api('GET', '/v1/tabs');
  await waitFor(async () => await page.locator('#controlBtn').isVisible(), 10_000, 'Take control button');
  assert.equal(
    await page.locator('#grid .tile-close:not([hidden])').count(),
    0,
    'close buttons stay hidden while the agent controls Chrome',
  );
  await page.locator('#controlBtn').click();
  await waitFor(
    async () => (await page.locator('#grid .tile-close:not([hidden])').count()) === 6,
    5_000,
    'manual close buttons',
  );
  const userTile = page.locator('#grid .tile').first();
  const userTabId = await userTile.getAttribute('data-tab-id');
  assert.ok(userTabId, 'manual close target has a tab id');
  await userTile.locator('.tile-close').click();
  await waitFor(
    async () => !(await api('GET', '/v1/tabs')).some((tab) => tab.id === userTabId),
    10_000,
    'manual tab close',
  );
  const afterUserClose = await api('GET', '/v1/closed?limit=10');
  const userClose = afterUserClose.entries.find((entry) => entry.tabId === userTabId);
  assert.equal(userClose?.closedBy, 'user', 'manual close is reported as a user action');
  const closedLookup = await fetch(`${base}/v1/eval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tabId: userTabId, script: '1' }),
  });
  assert.equal(closedLookup.status, 410);
  assert.match(await closedLookup.text(), /closed by the user/i);

  // The agent can close a tab after its work, and the reason is recorded separately.
  const remaining = await api('GET', '/v1/tabs');
  assert.ok(remaining.length > 0);
  const agentClose = await api('POST', '/v1/close', { tabId: remaining[0].id });
  assert.equal(agentClose.closedBy, 'agent');
  const afterAgentClose = await api('GET', '/v1/closed?limit=10');
  assert.equal(
    afterAgentClose.entries.find((entry) => entry.tabId === remaining[0].id)?.closedBy,
    'agent',
  );

  console.log('LIVE PANEL TEST PASSED');
} finally {
  if (browser) await browser.close().catch(() => {});
  try {
    await api('POST', '/v1/shutdown', {});
  } catch {}
  await sleep(700);
  browserd.kill('SIGTERM');
  await sleep(300);
  browserd.kill('SIGKILL');
  await new Promise((resolve) => site.close(resolve));
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  if (browserLog.includes('uncaughtException')) {
    console.error('browserd log tail:\n', browserLog.slice(-3000));
  }
}
