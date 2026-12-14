/**
 * Parsing/image smoke test: structured metadata, tables, forms, JSON-LD,
 * image listing, local data-URL download, and JPEG screenshots.
 *
 * Usage: BROWSERD_PORT=9333 node test/parse-images.mjs
 */
import fs from 'node:fs';

const port = Number(process.env.BROWSERD_PORT ?? 9333);
const base = process.env.BROWSERD_ENDPOINT ?? `http://127.0.0.1:${port}`;
const api = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text);
  return JSON.parse(text);
};

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z0QAAAABJRU5ErkJggg==';
const html = `<!doctype html><html lang="ru"><head><title>Parse Test Page</title>
<meta name="description" content="Test description"><meta property="og:title" content="OG Title">
<link rel="canonical" href="https://example.org/canonical">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Hello"}</script>
<style>body{margin:0;height:100vh}#bg{background-image:url(data:image/png;base64,${png});width:40px;height:40px}#px{width:50px;height:50px}</style>
</head><body><h1>Main Heading</h1><h2>Sub</h2><a href="https://example.com/external">External Link</a>
<a href="/relative">Relative Link</a>
<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>Alpha</td><td>1</td></tr></tbody></table>
<form action="/submit" method="post"><input name="q" placeholder="Search"><button type="submit">Go</button></form>
<img id="px" alt="Pixel" src="data:image/png;base64,${png}">
<div id="bg"></div><p>Visible body text for parsing.</p></body></html>`;
const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

const opened = await api('POST', '/v1/open', { url: dataUrl, newTab: true });
const tabId = opened.tab.id;
await new Promise((resolve) => setTimeout(resolve, 400));

const parsed = await api('POST', '/v1/parse', { tabId });
const checks = [
  ['title', parsed.title === 'Parse Test Page'],
  ['description', parsed.description === 'Test description'],
  ['canonical', parsed.canonical === 'https://example.org/canonical'],
  ['headings', parsed.headings.some((heading) => heading.level === 1 && heading.text === 'Main Heading')],
  ['links', parsed.links.some((link) => link.href === 'https://example.com/external')],
  ['tables', parsed.tables.length === 1 && parsed.tables[0].headers[0] === 'Name'],
  ['forms', parsed.forms.length === 1 && parsed.forms[0].fields.some((field) => field.name === 'q')],
  ['jsonld', parsed.jsonLd.some((item) => item['@type'] === 'Article')],
  ['text', parsed.text.includes('Visible body text')],
  ['parse saved', Boolean(parsed.path) && fs.existsSync(parsed.path)],
];
for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  parse ${name}`);

const listed = await api('GET', `/v1/images?tabId=${tabId}&maxImages=10`);
const listedOk = listed.images.some((image) => image.kind === 'img' && image.alt === 'Pixel');
console.log(`${listedOk ? 'PASS' : 'FAIL'}  images list (${listed.images.length})`);

const downloaded = await api('POST', '/v1/download-image', {
  tabId,
  url: `data:image/png;base64,${png}`,
  name: 'pixel-test',
});
const downloadOk =
  downloaded.mime === 'image/png' &&
  downloaded.width === 1 &&
  downloaded.height === 1 &&
  fs.existsSync(downloaded.path) &&
  fs.statSync(downloaded.path).size === downloaded.bytes;
console.log(`${downloadOk ? 'PASS' : 'FAIL'}  image download (${downloaded.bytes} bytes)`);

const bulk = await api('POST', '/v1/images', { tabId, download: true, maxImages: 5, maxDownloads: 2 });
const bulkOk = bulk.downloaded.length >= 1 && bulk.downloaded.every((item) => fs.existsSync(item.path));
console.log(`${bulkOk ? 'PASS' : 'FAIL'}  images download (${bulk.downloaded.length})`);

const screenshot = await api('POST', '/v1/screenshot', { tabId, format: 'jpeg', quality: 70 });
const shotOk =
  screenshot.format === 'jpeg' &&
  screenshot.mimeType === 'image/jpeg' &&
  screenshot.path.endsWith('.jpg') &&
  fs.existsSync(screenshot.path);
console.log(`${shotOk ? 'PASS' : 'FAIL'}  jpeg screenshot`);

await api('POST', '/v1/close', { tabId }).catch(() => {});
const ok = checks.every(([, value]) => value) && listedOk && downloadOk && bulkOk && shotOk;
console.log(ok ? 'PASS parse/images' : 'FAIL parse/images');
process.exit(ok ? 0 : 1);
