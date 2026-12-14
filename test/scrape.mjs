/**
 * End-to-end scraping test: full bundle, shadow DOM, iframe, network bodies,
 * annotated screenshot, OCR and crawl.
 *
 * Usage: BROWSERD_PORT=9333 node test/scrape.mjs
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
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
};

const html = `<!doctype html><html><head><title>Scrape Test</title></head><body style="background:#fff">
<h1 style="font-family:Arial;font-size:64px;margin:40px">OSINT SCRAPE TEST</h1>
<button style="font-size:32px;margin:40px">Click Me</button>
<div id="host"></div>
<iframe srcdoc="<h2>FRAME CONTENT</h2><p>Inside frame</p>"></iframe>
<script>
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<a href="https://example.com/shadow">Shadow Link</a><p>SHADOW TEXT</p>';
fetch('https://jsonplaceholder.typicode.com/todos/1').catch(() => {});
</script></body></html>`;
const opened = await api('POST', '/v1/open', {
  url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
  newTab: true,
});
const tabId = opened.tab.id;
await new Promise((resolve) => setTimeout(resolve, 2500));

const parsed = await api('POST', '/v1/parse', { tabId, includeImages: false });
check('shadow DOM', parsed.shadow.length > 0, parsed.shadow[0]?.text?.slice(0, 60));

const annotated = await api('POST', '/v1/screenshot', { tabId, annotate: true, maxMarks: 20 });
check('annotated screenshot', annotated.annotated && annotated.annotations.length > 0, `${annotated.annotationCount} marks`);

const ocr = await api('POST', '/v1/ocr', { tabId, lang: 'eng' });
check('OCR', /OSINT/i.test(ocr.text) && ocr.lines.length > 0, `${ocr.confidence}%`);

const scraped = await api('POST', '/v1/scrape', {
  tabId,
  includeImages: false,
  includeNetwork: true,
  includeNetworkBodies: true,
});
const files = scraped.files ?? {};
check('scrape returns manifest', Boolean(scraped.directory) && Object.keys(files).length >= 8, `${Object.keys(files).length} files`);
check('scrape has markdown', fs.existsSync(files['article.md'] ?? ''), files['article.md']);
check('scrape has frames', (scraped.counts?.frames ?? 0) > 0, `${scraped.counts?.frames}`);
check('scrape has network', (scraped.counts?.network ?? 0) > 0, `${scraped.counts?.network}`);
check('scrape has screenshot', Boolean(scraped.screenshotPath) && fs.existsSync(scraped.screenshotPath), scraped.screenshotPath);
const network = JSON.parse(fs.readFileSync(files['network.json'], 'utf8'));
check(
  'network body captured',
  network.requests.some((request) => request.url.includes('jsonplaceholder') && request.body?.includes('delectus')),
);

const crawl = await api('POST', '/v1/crawl', {
  url: 'https://example.com',
  maxPages: 2,
  maxDepth: 1,
  sameDomain: false,
  includeImages: false,
  includeScreenshot: false,
  delayMs: 100,
});
check('crawl follows links', crawl.processed >= 2 && crawl.records.some((record) => record.depth === 1), `${crawl.processed} pages`);

await api('POST', '/v1/close', { tabId }).catch(() => {});
console.log(process.exitCode ? 'FAIL scrape' : 'PASS scrape');
process.exit(process.exitCode ?? 0);
