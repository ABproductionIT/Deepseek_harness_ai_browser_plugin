import { rand, sleep } from './util.js';

const RECAPTCHA_ANCHOR = /recaptcha\/(api2|enterprise)\/anchor/i;
const RECAPTCHA_CHALLENGE = /recaptcha\/(api2|enterprise)\/bframe/i;
const HCAPTCHA = /hcaptcha\.com/i;
const TURNSTILE = /challenges\.cloudflare\.com/i;

/**
 * In-browser captcha handling.
 *
 * It does not use paid solving farms or defeat image challenges. What it does:
 *  - detects the common widgets (reCAPTCHA v2/enterprise, hCaptcha, Turnstile,
 *    Google's /sorry page, image/slider captchas);
 *  - clicks the "I'm not a robot" checkbox with a human pointer path, which is
 *    enough when the persistent profile has a good trust score;
 *  - waits for the challenge to disappear, and otherwise reports that a human
 *    must finish it in the visible Chrome window (the session then survives in
 *    the profile).
 */
export class CaptchaManager {
  /** @param {import('./session.js').BrowserSession} session */
  constructor(session) {
    this.session = session;
  }

  /** @param {any} tab */
  async detect(tab) {
    const page = tab.page;
    const url = page.url();
    const frames = page.frames();
    const recaptchaFrames = frames.filter((frame) => RECAPTCHA_ANCHOR.test(frame.url()));
    const challengeFrames = frames.filter((frame) => RECAPTCHA_CHALLENGE.test(frame.url()));
    const hcaptchaFrames = frames.filter((frame) => HCAPTCHA.test(frame.url()));
    const turnstileFrames = frames.filter((frame) => TURNSTILE.test(frame.url()));

    let pageInfo = { text: '', image: false, slider: false };
    try {
      pageInfo = await page.evaluate(() => ({
        text: (document.body?.innerText ?? '').slice(0, 4000),
        image: Boolean(
          document.querySelector(
            'img[src*="captcha" i], #captcha-form, input[name*="captcha" i], [class*="captcha-image" i]',
          ),
        ),
        slider: Boolean(
          document.querySelector('.geetest_slider, .nc_iconfont, [class*="slider-captcha" i], [id*="slider-captcha" i]'),
        ),
      }));
    } catch {
      /* page is navigating */
    }

    let challenge = false;
    for (const frame of challengeFrames) {
      challenge =
        challenge ||
        (await frame
          .locator('#rc-imageselect, .rc-imageselect-payload')
          .isVisible()
          .catch(() => false));
    }
    for (const frame of hcaptchaFrames) {
      challenge =
        challenge ||
        (await frame
          .locator('.challenge-container, div[class*="challenge"]')
          .first()
          .isVisible()
          .catch(() => false));
    }

    let type = 'none';
    if (recaptchaFrames.length > 0) type = 'recaptcha';
    if (hcaptchaFrames.length > 0) type = 'hcaptcha';
    if (turnstileFrames.length > 0) type = 'turnstile';
    if (pageInfo.image || pageInfo.slider) type = pageInfo.slider ? 'slider' : 'image';
    if (/\/sorry\//i.test(url)) type = 'google_sorry';
    if (
      type === 'none' &&
      /verify you are human|i'?m not a robot|unusual traffic|complete the captcha|are you a robot|not a robot/i.test(
        pageInfo.text,
      )
    ) {
      type = 'unknown';
    }

    const checkbox = type === 'none' ? null : await this.#findCheckbox(page);
    // A checked reCAPTCHA/hCaptcha box with no visible challenge means the widget
    // is satisfied even though its iframe stays in the DOM.
    const checkboxSolved = Boolean(checkbox?.checked) && !challenge;
    const present = (type !== 'none' && !checkboxSolved) || challenge;
    const text = pageInfo.text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 8)
      .join(' ')
      .slice(0, 600);

    return {
      present,
      solved: checkboxSolved,
      type,
      challenge,
      solvable: Boolean(checkbox) && !pageInfo.image && !pageInfo.slider,
      checkbox: checkbox
        ? {
            checked: checkbox.checked,
            frameUrl: checkbox.frame.url().slice(0, 200),
            x: Math.round(checkbox.x),
            y: Math.round(checkbox.y),
          }
        : null,
      frames: {
        recaptcha: recaptchaFrames.length,
        recaptchaChallenge: challengeFrames.length,
        hcaptcha: hcaptchaFrames.length,
        turnstile: turnstileFrames.length,
      },
      url,
      title: await page.title().catch(() => ''),
      text,
    };
  }

  /**
   * Locate a clickable checkbox and compute page-viewport coordinates.
   * @param {import('playwright-core').Page} page
   */
  async #findCheckbox(page) {
    const candidates = [
      { frame: RECAPTCHA_ANCHOR, selector: '#recaptcha-anchor, .recaptcha-checkbox' },
      { frame: HCAPTCHA, selector: '#checkbox, [role="checkbox"]' },
      { frame: TURNSTILE, selector: 'input[type="checkbox"], #checkbox, [role="checkbox"]' },
    ];
    let iframes;
    try {
      iframes = await page.evaluate(() =>
        [...document.querySelectorAll('iframe')].map((iframe, index) => ({
          index,
          src: iframe.src || '',
        })),
      );
    } catch {
      return null;
    }
    for (const candidate of candidates) {
      const frame = page.frames().find((item) => candidate.frame.test(item.url()));
      if (!frame) continue;
      const info = iframes.find((item) => candidate.frame.test(item.src));
      if (!info) continue;
      const checkbox = frame.locator(candidate.selector).first();
      if ((await checkbox.count().catch(() => 0)) === 0) continue;
      if (!(await checkbox.isVisible().catch(() => false))) continue;

      const iframeLocator = page.locator('iframe').nth(info.index);
      await iframeLocator.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => {});
      await sleep(250);
      // Playwright already reports frame content in main-viewport coordinates.
      const box = await checkbox.boundingBox().catch(() => null);
      if (!box) continue;

      let checked = (await checkbox.getAttribute('aria-checked').catch(() => null)) === 'true';
      if (!checked && typeof checkbox.isChecked === 'function') {
        checked = await checkbox.isChecked().catch(() => false);
      }
      return {
        frame,
        checkbox,
        checked,
        x: box.x + box.width / 2,
        y: box.y + box.height / 2,
      };
    }
    return null;
  }

  /**
   * Try the checkbox once, then wait briefly for the widget to disappear.
   * Never attempts image/slider challenges.
   * @param {any} tab
   * @param {{timeoutMs?: number}} [options]
   */
  async solve(tab, options = {}) {
    const timeoutMs = Number(options.timeoutMs ?? 8_000);
    const before = await this.detect(tab);
    if (!before.present) {
      return { ...before, solved: true, alreadyClear: true, attempted: false, elapsedMs: 0 };
    }
    if (!before.checkbox) {
      return {
        ...before,
        solved: false,
        attempted: false,
        reason: before.challenge ? 'challenge' : 'no_checkbox',
      };
    }
    if (Date.now() - (tab.lastCaptchaClickAt ?? 0) < 8_000) {
      return { ...before, solved: false, attempted: false, reason: 'cooldown' };
    }

    const started = Date.now();
    tab.lastCaptchaClickAt = Date.now();
    await tab.humanMouse.idle(rand(250, 650));
    await tab.humanMouse.clickPoint(before.checkbox.x, before.checkbox.y, { button: 'left' });
    await sleep(rand(900, 1_600));

    let after = before;
    while (Date.now() < started + timeoutMs) {
      try {
        after = await this.detect(tab);
      } catch {
        // Navigation destroys the execution context; give it a moment and retry.
        await tab.page.waitForLoadState('domcontentloaded', { timeout: 4_000 }).catch(() => {});
        await sleep(500);
        after = await this.detect(tab).catch(() => after);
      }
      if (!after.present) {
        return { ...after, solved: true, attempted: true, elapsedMs: Date.now() - started, method: 'checkbox' };
      }
      if (after.challenge) {
        return {
          ...after,
          solved: false,
          attempted: true,
          reason: 'challenge',
          elapsedMs: Date.now() - started,
          method: 'checkbox',
        };
      }
      await sleep(600);
    }

    return {
      ...after,
      solved: !after.present,
      attempted: true,
      reason: after.present ? 'still_present' : undefined,
      elapsedMs: Date.now() - started,
      method: 'checkbox',
    };
  }

  /**
   * Wait for a human (in the visible Chrome window) to finish a challenge.
   * @param {any} tab
   * @param {{timeoutMs?: number}} [options]
   */
  async waitUntilGone(tab, options = {}) {
    const timeoutMs = Number(options.timeoutMs ?? 60_000);
    const started = Date.now();
    let last = await this.detect(tab);
    while (last.present && Date.now() < started + timeoutMs) {
      await sleep(700);
      last = await this.detect(tab).catch(() => last);
    }
    return {
      ...last,
      solved: !last.present,
      waitedMs: Date.now() - started,
      reason: last.present ? 'timeout' : undefined,
    };
  }
}
