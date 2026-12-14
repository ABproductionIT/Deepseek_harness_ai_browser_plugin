import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Uniform random float in [min, max). */
export function rand(min, max) {
  return min + Math.random() * (max - min);
}

/** Integer random in [min, max]. */
export function randInt(min, max) {
  return Math.floor(rand(min, max + 1));
}

export function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/** Distribute delay around a base value without looking like a fixed loop. */
export function typingDelay(base = 85) {
  const roll = Math.random();
  if (roll < 0.06) return randInt(220, 420);
  if (roll < 0.16) return randInt(130, 220);
  return randInt(Math.max(28, base - 35), base + 45);
}

export function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 23);
}

export function safeHost(url) {
  try {
    const u = new URL(url);
    return (u.hostname || 'page').replace(/[^a-zA-Z0-9.-]/g, '_').slice(0, 60);
  } catch {
    return 'page';
  }
}

export function safeFilename(name, fallback = 'file') {
  const cleaned = String(name ?? '')
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

export function truncate(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[...truncated ${text.length - max} characters; full content saved to file]`;
}

export function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

export function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, `${base}${ext}`);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${i}${ext}`);
    i += 1;
  }
  return candidate;
}

/** Run async work over items with a fixed concurrency limit. */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await worker(items[index], index) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}
