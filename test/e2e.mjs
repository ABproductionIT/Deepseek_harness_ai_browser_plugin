/**
 * End-to-end smoke test for the REST service.
 *
 * It opens a fresh tab (so the user's current tab is untouched), checks source,
 * snapshot, ref-based click, screenshot and Bing search, then closes the tab.
 *
 * Usage: node test/e2e.mjs
 */
import fs from 'node:fs';
import { BrowserdClient } from '../src/client.js';

const client = new BrowserdClient();
const results = [];
const check = (name, condition, detail = '') => {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!condition) process.exitCode = 1;
};

const health = await client.request('GET', '/healthz');
check('healthz', health.ok === true, health.name);

const opened = await client.request('POST', '/v1/open', { url: 'https://example.com', newTab: true });
const tabId = opened.tab.id;
check('open', opened.tab.url.startsWith('https://example.com'), opened.tab.url);

const source = await client.request('GET', '/v1/source', null, {
  query: { tabId, format: 'html', maxChars: 0 },
});
check('source html', /<!doctype html>/i.test(source.content), `${source.chars} chars`);
check('source saved', Boolean(source.path) && fs.existsSync(source.path), source.path);

const snapshot = await client.request('GET', '/v1/snapshot', null, {
  query: { tabId, maxElements: 10, includeText: false },
});
check('snapshot elements', snapshot.elements.length > 0, `${snapshot.elements.length} elements`);
const link = snapshot.elements.find((element) => element.tag === 'a');
check('snapshot link ref', Boolean(link?.ref), link?.href);

const clicked = await client.request('POST', '/v1/click', { tabId, ref: link.ref });
check('click navigates', /iana\.org/.test(clicked.url), clicked.url);

const shot = await client.request('POST', '/v1/screenshot', { tabId, fullPage: false });
check('screenshot', fs.existsSync(shot.path) && shot.bytes > 1000, `${shot.bytes} bytes`);

const search = await client.request('POST', '/v1/search', {
  query: 'deepseek harness',
  engine: 'bing',
  maxResults: 3,
  tabId,
});
check('bing search', search.ok && search.results.length > 0, `${search.results.length} results`);
check('bing urls', search.results.every((result) => /^https?:/.test(result.url)), search.results[0]?.url);

await client.request('POST', '/v1/close', { tabId });
check('tab closed', true);

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
