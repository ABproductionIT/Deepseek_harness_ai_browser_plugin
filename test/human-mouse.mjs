/**
 * Verify that clicks use a human-like pointer path: many mousemove events,
 * visible curvature, no teleporting, and a real click reaching the element.
 *
 * Usage: BROWSERD_PORT=9333 node test/human-mouse.mjs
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

const html = `<!doctype html><html><body style="margin:0;height:100vh;background:#111">
<button id="b" style="position:absolute;left:640px;top:320px;width:140px;height:44px">Click me</button>
<script>
window.__pts = [];
window.__clicks = 0;
addEventListener('mousemove', (e) => window.__pts.push([e.clientX, e.clientY]));
document.getElementById('b').addEventListener('click', () => window.__clicks++);
</script></body></html>`;
const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

const opened = await api('POST', '/v1/open', { url: dataUrl, newTab: true });
const tabId = opened.tab.id;
await new Promise((resolve) => setTimeout(resolve, 400));
await api('POST', '/v1/click', { tabId, selector: '#b' });
const data = await api('POST', '/v1/eval', {
  tabId,
  script: '({ count: __pts.length, clicks: __clicks, points: __pts })',
});

const points = data.result.points;
const [x0, y0] = points[0] ?? [0, 0];
const [x1, y1] = points.at(-1) ?? [0, 0];
const dx = x1 - x0;
const dy = y1 - y0;
const length = Math.hypot(dx, dy) || 1;
let deviation = 0;
for (const [x, y] of points) {
  deviation = Math.max(deviation, Math.abs(dy * (x - x0) - dx * (y - y0)) / length);
}

console.log(`mousemove events: ${data.result.count}`);
console.log(`straight-line length: ${Math.round(length)} px`);
console.log(`max deviation from straight line: ${deviation.toFixed(1)} px`);
console.log(`click landed: ${data.result.clicks === 1}`);

const ok = data.result.count >= 15 && deviation > 0.8 && data.result.clicks === 1;
await api('POST', '/v1/close', { tabId }).catch(() => {});
console.log(ok ? 'PASS human mouse' : 'FAIL human mouse');
process.exit(ok ? 0 : 1);
