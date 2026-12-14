import { rand, randInt, sleep } from './util.js';

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2);

/**
 * Human-like pointer control for one page.
 *
 * Real cursors do not jump between points: they accelerate, drift, overshoot
 * slightly, correct, pause, and leave the target after a click. The service
 * still uses Playwright's CDP mouse (trusted browser events); only the path,
 * speed and timing are synthetic.
 */
export class HumanMouse {
  /** @param {import('playwright-core').Page} page */
  constructor(page) {
    this.page = page;
    this.x = null;
    this.y = null;
    this.viewport = null;
    this.lastMoveAt = 0;
  }

  async #size() {
    if (!this.viewport) {
      this.viewport = await this.page
        .evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
        .catch(() => null);
      if (!this.viewport?.width) this.viewport = { width: 1280, height: 720 };
    }
    return this.viewport;
  }

  /** Put the virtual cursor at a plausible spot the first time. */
  async ensurePosition() {
    if (this.x !== null) return;
    const { width, height } = await this.#size();
    this.x = rand(width * 0.18, width * 0.82);
    this.y = rand(height * 0.18, height * 0.72);
    await this.page.mouse.move(this.x, this.y).catch(() => {});
    await sleep(rand(70, 200));
  }

  /**
   * Move along a cubic Bezier with variable speed, tremor and occasional
   * overshoot followed by a short correction.
   * @param {number} targetX
   * @param {number} targetY
   * @param {{overshoot?: boolean}} [options]
   */
  async moveTo(targetX, targetY, options = {}) {
    await this.ensurePosition();
    const { width, height } = await this.#size();
    const tx = clamp(targetX, 2, width - 2);
    const ty = clamp(targetY, 2, height - 2);
    const sx = this.x;
    const sy = this.y;
    const dx = tx - sx;
    const dy = ty - sy;
    const distance = Math.hypot(dx, dy);
    if (distance < 1.5) {
      await sleep(rand(20, 60));
      return;
    }

    const angle = Math.atan2(dy, dx);
    const perpX = -Math.sin(angle);
    const perpY = Math.cos(angle);
    const doOvershoot = options.overshoot ?? Math.random() < 0.32;
    const overshootPx = doOvershoot ? rand(3, Math.min(15, distance * 0.3)) : 0;
    const endX = tx + Math.cos(angle) * overshootPx;
    const endY = ty + Math.sin(angle) * overshootPx;

    // Control points: a slight sideways arc, never a ruler-straight line.
    const bend1 = rand(-0.14, 0.14) * distance + rand(-16, 16);
    const bend2 = rand(-0.14, 0.14) * distance + rand(-16, 16);
    const c1x = sx + (endX - sx) * rand(0.2, 0.38) + perpX * bend1;
    const c1y = sy + (endY - sy) * rand(0.2, 0.38) + perpY * bend1;
    const c2x = sx + (endX - sx) * rand(0.62, 0.8) + perpX * bend2;
    const c2y = sy + (endY - sy) * rand(0.62, 0.8) + perpY * bend2;

    const steps = clamp(Math.round(distance / 7), 12, 55);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = easeInOutCubic(t);
      const inv = 1 - u;
      const x = inv ** 3 * sx + 3 * inv ** 2 * u * c1x + 3 * inv * u ** 2 * c2x + u ** 3 * endX;
      const y = inv ** 3 * sy + 3 * inv ** 2 * u * c1y + 3 * inv * u ** 2 * c2y + u ** 3 * endY;
      const tremor = Math.sin(Math.PI * t) * rand(-1.6, 1.6);
      await this.page.mouse.move(x + perpX * tremor, y + perpY * tremor).catch(() => {});
      this.lastMoveAt = Date.now();
      // Slower in the middle of the path, faster when leaving/arriving.
      await sleep(rand(2, 7) * (0.7 + Math.sin(Math.PI * t)));
      if (Math.random() < 0.035) await sleep(rand(25, 80));
    }

    if (doOvershoot) {
      const n = randInt(4, 8);
      const ox = endX;
      const oy = endY;
      for (let i = 1; i <= n; i++) {
        const t = easeInOutCubic(i / n);
        await this.page.mouse
          .move(ox + (tx - ox) * t + rand(-0.8, 0.8), oy + (ty - oy) * t + rand(-0.8, 0.8))
          .catch(() => {});
        await sleep(rand(4, 10));
      }
    }

    this.x = tx;
    this.y = ty;
    await sleep(rand(35, 100));
  }

  /**
   * Move to a point, hover, press, release, and drift away like a person.
   * @param {number} x
   * @param {number} y
   * @param {{button?: 'left'|'right'|'middle', clickCount?: number}} [options]
   */
  async clickPoint(x, y, options = {}) {
    const button = options.button ?? 'left';
    const clickCount = Math.max(1, Number(options.clickCount) || 1);
    await this.moveTo(x, y, { overshoot: Math.random() < 0.55 });
    await sleep(rand(70, 240));
    if (Math.random() < 0.55) {
      await this.page.mouse.move(x + rand(-1.2, 1.2), y + rand(-1.2, 1.2)).catch(() => {});
    }
    for (let i = 0; i < clickCount; i++) {
      await this.page.mouse.down({ button }).catch(() => {});
      await sleep(rand(45, 115));
      await this.page.mouse.up({ button }).catch(() => {});
      if (i + 1 < clickCount) await sleep(rand(70, 150));
    }
    await sleep(rand(60, 170));
    if (Math.random() < 0.6) {
      const { width, height } = await this.#size();
      const nx = clamp(x + rand(-12, 12), 2, width - 2);
      const ny = clamp(y + rand(-9, 9), 2, height - 2);
      const n = randInt(2, 5);
      for (let i = 1; i <= n; i++) {
        const t = i / n;
        await this.page.mouse.move(x + (nx - x) * t + rand(-0.6, 0.6), y + (ny - y) * t + rand(-0.6, 0.6)).catch(() => {});
        await sleep(rand(5, 12));
      }
      this.x = nx;
      this.y = ny;
    }
  }

  /** Tiny idle drift that keeps the pointer alive without moving focus. */
  async jiggle() {
    if (this.x === null) return;
    const { width, height } = await this.#size();
    const nx = clamp(this.x + rand(-3, 3), 2, width - 2);
    const ny = clamp(this.y + rand(-3, 3), 2, height - 2);
    await this.page.mouse.move(nx, ny).catch(() => {});
    this.x = nx;
    this.y = ny;
  }

  /** Small wandering movements while the page loads or a search is typed. */
  async idle(ms) {
    const until = Date.now() + Math.max(0, ms);
    while (Date.now() < until) {
      await sleep(rand(220, 650));
      await this.jiggle();
    }
  }

  /** Wheel scrolling split into several ticks with easing and pauses. */
  async wheel(dx, dy) {
    const ticks = randInt(4, 10);
    let remainingX = Number(dx) || 0;
    let remainingY = Number(dy) || 0;
    for (let i = 0; i < ticks; i++) {
      const left = ticks - i;
      const stepX = remainingX / left + rand(-1.5, 1.5);
      const stepY = remainingY / left + rand(-8, 8);
      await this.page.mouse.wheel(stepX, stepY).catch(() => {});
      remainingX -= stepX;
      remainingY -= stepY;
      await sleep(rand(28, 85));
      if (Math.random() < 0.12) await sleep(rand(120, 300));
    }
  }
}
