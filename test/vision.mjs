/**
 * Local vision test: bundled YOLOS object detection, Places365 scene labels,
 * and default Tesseract OCR on a screenshot.
 *
 * Usage: BROWSERD_PORT=9333 node test/vision.mjs
 */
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

// OCR + scene on a rendered page.
const html =
  '<!doctype html><html><body style="background:#fff"><h1 style="font-family:Arial;font-size:64px">HELLO VISION TEXT</h1></body></html>';
const opened = await api('POST', '/v1/open', {
  url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
  newTab: true,
});
const tabId = opened.tab.id;
const pageVision = await api('POST', '/v1/vision', { tabId });
check('OCR from screenshot', /HELLO VISION/i.test(pageVision.ocr?.text ?? ''), pageVision.ocr?.text?.slice(0, 60));
check('scene labels', Array.isArray(pageVision.scene) && pageVision.scene.length > 0, pageVision.scene?.[0]?.label);

// Object detection on a real photo (network fixture, inference itself is local).
let samplePath = null;
try {
  const downloaded = await api('POST', '/v1/download-image', {
    tabId,
    url: 'https://raw.githubusercontent.com/ultralytics/assets/main/im/bus.jpg',
    name: 'vision-bus',
  });
  samplePath = downloaded.path;
} catch {
  console.log('SKIP  sample download failed');
}
if (samplePath) {
  const vision = await api('POST', '/v1/vision', { imagePath: samplePath, includeOcr: false });
  const labels = Object.keys(vision.objectCounts ?? {});
  check('object detection', labels.includes('bus') && labels.includes('person'), labels.join(', '));
  check('scene recognition', (vision.scene?.length ?? 0) > 0, vision.scene?.[0]?.label);
  check('vision summary', Boolean(vision.summary), vision.summary);
}

await api('POST', '/v1/close', { tabId }).catch(() => {});
console.log(process.exitCode ? 'FAIL vision' : 'PASS vision');
process.exit(process.exitCode ?? 0);
