/**
 * Verify in-browser captcha detection and checkbox handling against the
 * official reCAPTCHA v2 demo. Image challenges are intentionally not solved.
 *
 * Usage: BROWSERD_PORT=9333 node test/captcha-demo.mjs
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

await api('POST', '/v1/navigate', { url: 'https://www.google.com/recaptcha/api2/demo' });
await new Promise((resolve) => setTimeout(resolve, 1500));

const status = await api('GET', '/v1/captcha');
console.log('detected:', {
  present: status.present,
  type: status.type,
  solvable: status.solvable,
  checked: status.checkbox?.checked,
});
if (!status.present || status.type !== 'recaptcha' || !status.solvable) {
  console.log('FAIL detection');
  process.exit(1);
}

const result = await api('POST', '/v1/captcha/solve', { timeoutMs: 10_000 });
console.log('solve:', {
  solved: result.solved,
  attempted: result.attempted,
  reason: result.reason,
  challenge: result.challenge,
  checked: result.checkbox?.checked,
  elapsedMs: result.elapsedMs,
});

const detectionOk = status.present && status.type === 'recaptcha' && status.solvable;
const solveOk = result.solved || result.challenge || result.reason === 'still_present';
console.log(detectionOk && solveOk ? 'PASS captcha handling' : 'FAIL captcha handling');
process.exit(detectionOk && solveOk ? 0 : 1);
