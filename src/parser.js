/**
 * In-page collectors for structured parsing. They only read the live DOM and
 * return plain JSON; saving/downloading is done by BrowserSession.
 */

/** @param {import('playwright-core').Page} page */
export async function collectPage(page, options = {}) {
  const defaults = {
    includeMeta: true,
    includeLinks: true,
    includeTables: true,
    includeForms: true,
    includeJsonLd: true,
    includeText: true,
    maxLinks: 200,
    maxHeadings: 100,
    maxTables: 10,
    maxTableRows: 100,
    maxTableCols: 20,
    maxForms: 10,
    maxFormFields: 60,
    maxJsonLd: 20,
    maxJsonLdChars: 40_000,
    maxTextChars: 12_000,
    includeShadow: true,
    maxShadowRoots: 20,
    maxShadowText: 2_000,
  };
  return page.evaluate((opts) => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const meta = {};
    for (const element of document.querySelectorAll('meta')) {
      const key = element.getAttribute('property') || element.getAttribute('name') || element.getAttribute('itemprop');
      const content = element.getAttribute('content');
      if (key && content && meta[key] === undefined) meta[key] = content;
    }
    const link = (rel) => {
      const found = [...document.querySelectorAll('link[rel]')].find((el) =>
        (el.getAttribute('rel') || '').toLowerCase().split(/\s+/).includes(rel),
      );
      return found ? found.href : undefined;
    };
    const headings = [...document.querySelectorAll('h1, h2, h3')]
      .slice(0, opts.maxHeadings)
      .map((element) => ({ level: Number(element.tagName.slice(1)), text: clean(element.innerText || element.textContent).slice(0, 300) }))
      .filter((item) => item.text);
    const feeds = [...document.querySelectorAll('link[rel="alternate"]')]
      .filter((el) => /(rss|atom)/i.test(el.getAttribute('type') || ''))
      .slice(0, 10)
      .map((el) => ({ href: el.href, type: el.getAttribute('type'), title: el.getAttribute('title') || undefined }));

    let links = [];
    if (opts.includeLinks) {
      const seen = new Set();
      for (const anchor of document.querySelectorAll('a[href]')) {
        if (links.length >= opts.maxLinks) break;
        const href = anchor.href;
        if (!href || /^javascript:/i.test(href) || seen.has(href)) continue;
        seen.add(href);
        let external = false;
        try {
          external = new URL(href).origin !== location.origin;
        } catch {
          /* keep relative/malformed hrefs */
        }
        links.push({
          href,
          text: clean(anchor.innerText || anchor.textContent).slice(0, 200),
          title: anchor.getAttribute('title') || undefined,
          rel: anchor.getAttribute('rel') || undefined,
          target: anchor.getAttribute('target') || undefined,
          external,
        });
      }
    }

    let tables = [];
    if (opts.includeTables) {
      for (const table of [...document.querySelectorAll('table')].slice(0, opts.maxTables)) {
        const rows = [...table.rows].slice(0, opts.maxTableRows).map((row) =>
          [...row.cells].slice(0, opts.maxTableCols).map((cell) => clean(cell.innerText || cell.textContent)),
        );
        let headers = [...table.querySelectorAll('thead tr:last-child th')].slice(0, opts.maxTableCols).map((cell) => clean(cell.innerText));
        if (headers.length === 0 && table.rows[0]) {
          const first = [...table.rows[0].cells].filter((cell) => cell.tagName === 'TH');
          if (first.length > 0) headers = first.slice(0, opts.maxTableCols).map((cell) => clean(cell.innerText));
        }
        tables.push({
          caption: clean(table.querySelector('caption')?.innerText || '') || undefined,
          headers,
          rows,
        });
      }
    }

    let forms = [];
    if (opts.includeForms) {
      forms = [...document.forms].slice(0, opts.maxForms).map((form) => ({
        action: form.getAttribute('action') || form.action || undefined,
        method: (form.getAttribute('method') || form.method || 'get').toUpperCase(),
        id: form.getAttribute('id') || undefined,
        name: form.getAttribute('name') || undefined,
        fields: [...form.elements].slice(0, opts.maxFormFields).map((field) => ({
          tag: field.tagName.toLowerCase(),
          name: field.getAttribute('name') || undefined,
          type: field.getAttribute('type') || undefined,
          placeholder: field.getAttribute('placeholder') || undefined,
          id: field.getAttribute('id') || undefined,
        })),
      }));
    }

    let jsonLd = [];
    if (opts.includeJsonLd) {
      for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, opts.maxJsonLd)) {
        const raw = (script.textContent || '').trim();
        try {
          const parsed = JSON.parse(raw);
          const encoded = JSON.stringify(parsed);
          jsonLd.push(
            encoded.length > opts.maxJsonLdChars
              ? { truncated: true, preview: encoded.slice(0, opts.maxJsonLdChars) }
              : parsed,
          );
        } catch {
          jsonLd.push({ invalid: true, preview: raw.slice(0, 1000) });
        }
      }
    }

    let text = '';
    if (opts.includeText) {
      const root = document.querySelector('article, main, [role="main"]') || document.body;
      text = (root?.innerText ?? '')
        .replace(/\r/g, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, opts.maxTextChars);
    }
    const fullTextLength = (document.body?.innerText ?? '').length;
    const wordCount = (document.body?.innerText ?? '').match(/[\p{L}][\p{L}\p{N}'-]*/gu)?.length ?? 0;

    const shadow = [];
    if (opts.includeShadow) {
      const walkShadow = (root, depth = 0) => {
        if (depth > 6 || shadow.length >= opts.maxShadowRoots) return;
        for (const host of root.querySelectorAll('*')) {
          if (shadow.length >= opts.maxShadowRoots) return;
          const shadowRoot = host.shadowRoot;
          if (!shadowRoot) continue;
          const shadowText = (shadowRoot.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, opts.maxShadowText);
          const shadowLinks = [...shadowRoot.querySelectorAll('a[href]')].slice(0, 50).map((anchor) => {
            let external = false;
            try {
              external = new URL(anchor.href).origin !== location.origin;
            } catch {
              /* ignore */
            }
            return {
              href: anchor.href,
              text: clean(anchor.innerText || anchor.textContent).slice(0, 200),
              external,
            };
          });
          const shadowImages = [...shadowRoot.querySelectorAll('img')].slice(0, 30).map((img) => ({
            url: img.currentSrc || img.src,
            alt: clean(img.alt) || undefined,
            width: img.naturalWidth,
            height: img.naturalHeight,
          }));
          const shadowInputs = [...shadowRoot.querySelectorAll('input, button, select, textarea, [role="button"]')]
            .slice(0, 50)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              name: el.getAttribute('name') || undefined,
              type: el.getAttribute('type') || undefined,
              label: clean(el.getAttribute('aria-label') || el.innerText || el.textContent).slice(0, 120),
            }));
          shadow.push({
            tag: host.tagName.toLowerCase(),
            id: host.id || undefined,
            className: typeof host.className === 'string' ? host.className.slice(0, 120) : undefined,
            text: shadowText,
            links: shadowLinks,
            images: shadowImages,
            inputs: shadowInputs,
          });
          walkShadow(shadowRoot, depth + 1);
        }
      };
      walkShadow(document);
    }

    return {
      url: location.href,
      title: document.title,
      description: clean(meta.description || meta['og:description'] || meta['twitter:description'] || '') || undefined,
      lang: document.documentElement.lang || undefined,
      dir: document.documentElement.dir || undefined,
      charset: document.characterSet,
      canonical: link('canonical'),
      favicon: link('icon'),
      manifest: link('manifest'),
      viewport: { width: innerWidth, height: innerHeight },
      meta: opts.includeMeta ? meta : undefined,
      headings,
      links,
      tables,
      forms,
      jsonLd,
      feeds,
      shadow,
      text,
      textChars: text.length,
      fullTextChars: fullTextLength,
      wordCount,
      counts: {
        headings: headings.length,
        links: links.length,
        tables: tables.length,
        forms: forms.length,
        jsonLd: jsonLd.length,
        feeds: feeds.length,
        shadow: shadow.length,
      },
    };
  }, { ...defaults, ...options });
}

/** @param {import('playwright-core').Page} page */
export async function collectImages(page, options = {}) {
  const defaults = {
    maxImages: 50,
    minWidth: 0,
    minHeight: 0,
    includeBackground: true,
    maxBackgroundElements: 2500,
  };
  return page.evaluate((opts) => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const items = [];
    const seen = new Set();
    const add = (url, data) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      items.push({ index: items.length, url, ...data });
    };
    const dims = (element, width, height) => {
      const rect = element.getBoundingClientRect();
      const displayWidth = Math.round(rect.width);
      const displayHeight = Math.round(rect.height);
      const actualWidth = Math.round(Number(width) || displayWidth);
      const actualHeight = Math.round(Number(height) || displayHeight);
      return {
        width: actualWidth,
        height: actualHeight,
        displayWidth,
        displayHeight,
        visible: displayWidth > 1 && displayHeight > 1,
        inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth,
      };
    };
    const minWidth = Number(opts.minWidth) || 0;
    const minHeight = Number(opts.minHeight) || 0;

    for (const img of document.images) {
      if (items.length >= opts.maxImages) break;
      const lazy =
        img.getAttribute('data-src') ||
        img.getAttribute('data-original') ||
        img.getAttribute('data-lazy-src') ||
        img.getAttribute('data-lazy') ||
        '';
      const url = img.currentSrc || img.src || lazy;
      if (!url) continue;
      const geometry = dims(img, img.naturalWidth, img.naturalHeight);
      if (minWidth && geometry.width < minWidth) continue;
      if (minHeight && geometry.height < minHeight) continue;
      add(url, {
        kind: 'img',
        alt: clean(img.alt) || undefined,
        title: clean(img.getAttribute('title') || '') || undefined,
        lazyUrl: lazy && lazy !== url ? lazy : undefined,
        loading: img.getAttribute('loading') || undefined,
        srcset: img.getAttribute('srcset') || undefined,
        ...geometry,
      });
    }

    if (opts.includeBackground) {
      const all = [...document.querySelectorAll('*')].slice(0, opts.maxBackgroundElements);
      for (const element of all) {
        if (items.length >= opts.maxImages) break;
        const background = getComputedStyle(element).backgroundImage;
        if (!background || background === 'none') continue;
        const matches = [...background.matchAll(/url\((["']?)(.*?)\1\)/g)];
        for (const match of matches) {
          if (items.length >= opts.maxImages) break;
          const url = match[2];
          if (!url) continue;
          const geometry = dims(element);
          if (minWidth && geometry.width < minWidth) continue;
          if (minHeight && geometry.height < minHeight) continue;
          add(url, {
            kind: 'background',
            alt: undefined,
            title: undefined,
            loading: undefined,
            srcset: undefined,
            tag: element.tagName.toLowerCase(),
            id: element.id || undefined,
            className: typeof element.className === 'string' ? element.className.slice(0, 120) : undefined,
            ...geometry,
          });
        }
      }
    }

    return {
      url: location.href,
      title: document.title,
      total: items.length,
      images: items.slice(0, opts.maxImages),
    };
  }, { ...defaults, ...options });
}

/**
 * Collect structured data from every sub-frame (same-origin and cross-origin
 * frames Playwright can reach). Useful when the main page is just a shell.
 * @param {import('playwright-core').Page} page
 */
export async function collectFrames(page, options = {}) {
  const maxFrames = Number(options.maxFrames ?? 12);
  const frames = page.frames().filter((frame) => frame !== page.mainFrame()).slice(0, maxFrames);
  const result = [];
  for (const frame of frames) {
    try {
      const data = await collectPage(frame, {
        includeMeta: true,
        includeLinks: true,
        includeTables: true,
        includeForms: true,
        includeJsonLd: options.includeJsonLd ?? false,
        includeText: true,
        includeShadow: options.includeShadow ?? true,
        maxLinks: options.maxLinks ?? 100,
        maxTables: options.maxTables ?? 5,
        maxTableRows: options.maxTableRows ?? 50,
        maxTextChars: options.maxTextChars ?? 4_000,
        maxShadowRoots: options.maxShadowRoots ?? 10,
      });
      let html = null;
      try {
        html = await frame.content();
      } catch {
        /* frame detached */
      }
      result.push({
        url: frame.url(),
        name: frame.name() || undefined,
        title: data.title,
        text: data.text,
        links: data.links,
        tables: data.tables,
        forms: data.forms,
        shadow: data.shadow,
        counts: data.counts,
        html: html && html.length <= 200_000 ? html : undefined,
        htmlTruncated: Boolean(html && html.length > 200_000),
      });
    } catch (error) {
      result.push({ url: frame.url(), error: String(error?.message ?? error) });
    }
  }
  return { frameCount: result.length, frames: result };
}
