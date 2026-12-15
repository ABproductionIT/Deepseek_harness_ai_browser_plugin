/**
 * Schema extraction for a live page.
 *
 * A schema is either a JSON Schema-like object (with optional `x-extract` /
 * `x-jsonld` hints per property) or a compact field map:
 *
 *   { "title": "h1", "price": { "selector": ".price", "type": "number" } }
 *
 * Deterministic sources run first (DOM selectors, page metadata, JSON-LD).
 * Fields that remain missing are handed to an optional OpenAI-compatible LLM
 * endpoint; when no endpoint is configured the result lists the gaps so the
 * calling agent can fill them itself.
 */

const COMMON_META_KEYS = ['title', 'name', 'description', 'url', 'canonical', 'image', 'author', 'date', 'published'];

function clean(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/** Resolve a dot/bracket path such as `a.b[0].c` against a JSON value. */
export function getPath(value, path) {
  if (value === undefined || value === null) return undefined;
  if (path === undefined || path === null || path === '') return value;
  const parts = [];
  String(path)
    .replace(/\[(\d+)\]/g, '.$1')
    .replace(/\[['"]([^'"]+)['"]\]/g, '.$1')
    .split('.')
    .filter((part) => part !== '')
    .forEach((part) => parts.push(part));
  let current = value;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

/**
 * Find the first JSON-LD object that has a key matching `name` (case
 * insensitive) and return its value. Returns `{ value, index, key }`.
 */
export function findJsonLdValue(jsonLd, name, path) {
  const blocks = Array.isArray(jsonLd) ? jsonLd : [];
  if (path) {
    const whole = getPath(blocks, path);
    if (whole !== undefined && whole !== null) return { value: whole, index: 0, key: path };
    for (let index = 0; index < blocks.length; index++) {
      const value = getPath(blocks[index], path);
      if (value !== undefined && value !== null) return { value, index, key: path };
    }
    return { value: undefined, index: -1, key: null };
  }
  const wanted = String(name ?? '').toLowerCase();
  for (let index = 0; index < blocks.length; index++) {
    const found = searchKey(blocks[index], wanted);
    if (found !== undefined) return { value: found, index, key: wanted };
  }
  return { value: undefined, index: -1, key: null };
}

function searchKey(value, wanted) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = searchKey(item, wanted);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (key.toLowerCase() === wanted && child !== undefined && child !== null && child !== '') return child;
  }
  for (const child of Object.values(value)) {
    const found = searchKey(child, wanted);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Normalize both supported schema shapes into an ordered field list.
 * @param {Record<string, any>} schema
 */
export function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('schema must be an object');
  }
  const isJsonSchema = schema.type !== undefined || schema.properties !== undefined;
  const properties = isJsonSchema ? schema.properties ?? {} : schema;
  if (!properties || typeof properties !== 'object') throw new Error('schema has no properties');
  const fields = [];
  for (const [name, raw] of Object.entries(properties)) {
    if (isJsonSchema && ['additionalProperties', '$schema', 'required'].includes(name)) continue;
    const hint = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { selector: String(raw ?? '') };
    const xExtract = hint['x-extract'] ?? hint.extract ?? hint;
    const descriptor =
      typeof xExtract === 'string'
        ? { selector: xExtract }
        : xExtract && typeof xExtract === 'object'
          ? { ...xExtract }
          : {};
    if (hint['x-jsonld'] !== undefined) descriptor.jsonld = hint['x-jsonld'];
    if (hint['x-jsonld-path'] !== undefined) descriptor.jsonldPath = hint['x-jsonld-path'];
    if (hint['x-const'] !== undefined) descriptor.const = hint['x-const'];
    if (hint['x-default'] !== undefined) descriptor.default = hint['x-default'];
    if (descriptor.selector === undefined && raw && typeof raw === 'object' && typeof raw.selector === 'string') {
      descriptor.selector = raw.selector;
    }
    if (isJsonSchema && hint.type) descriptor.type = descriptor.type ?? hint.type;
    if (isJsonSchema && hint.items?.type) descriptor.itemType = descriptor.itemType ?? hint.items.type;
    fields.push({ name, descriptor, schemaNode: raw, required: Array.isArray(schema.required) && schema.required.includes(name) });
  }
  return { isJsonSchema, fields };
}

/** Evaluate one DOM descriptor against a tab page. */
async function domExtract(page, descriptor) {
  const selectors = descriptor.selectors ?? (descriptor.selector ? [descriptor.selector] : []);
  if (selectors.length === 0) return undefined;
  const attr = descriptor.attr ?? 'text';
  const all = Boolean(descriptor.all || descriptor.multiple || descriptor.type === 'array');
  for (const selector of selectors) {
    try {
      const locator = page.locator(selector);
      if (all) {
        const values = await locator.evaluateAll(
          (elements, attrName) =>
            elements.map((element) => {
              if (attrName === 'text') return element.innerText ?? element.textContent ?? '';
              if (attrName === 'html') return element.innerHTML ?? '';
              return element.getAttribute(attrName) ?? '';
            }),
          attr,
        );
        if (values.length > 0) return values.map(clean).filter((value) => value !== '');
        continue;
      }
      const first = locator.first();
      if ((await first.count()) === 0) continue;
      let value;
      if (attr === 'text') value = await first.innerText().catch(async () => first.textContent());
      else if (attr === 'html') value = await first.innerHTML();
      else value = await first.getAttribute(attr);
      if (value !== null && value !== undefined) return clean(value);
    } catch {
      /* try the next selector */
    }
  }
  return undefined;
}

/** Coerce a raw string to the requested type. */
export function coerce(value, type, descriptor = {}) {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map((item) => coerce(item, descriptor.itemType ?? type, descriptor));
  if (type === 'array') return Array.isArray(value) ? value : [value];
  if (type === 'number' || type === 'integer' || type === 'int' || type === 'float') {
    if (typeof value === 'number') return type === 'integer' || type === 'int' ? Math.trunc(value) : value;
    let raw = String(value).replace(/\u00a0/g, ' ').replace(/[^0-9.,\-]/g, '');
    if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)) raw = raw.replace(/,/g, '');
    else if (/^-?\d+,\d+$/.test(raw)) raw = raw.replace(',', '.');
    const match = raw.match(/-?\d+(?:\.\d+)?/);
    if (!match) return undefined;
    const number = Number(match[0]);
    return Number.isFinite(number) ? (type === 'integer' || type === 'int' ? Math.trunc(number) : number) : undefined;
  }
  if (type === 'boolean' || type === 'bool') {
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on', 'да'].includes(String(value).trim().toLowerCase());
  }
  if (type === 'string' || type === 'text') return clean(value);
  return value;
}

function applyPattern(value, descriptor) {
  if (value === undefined || value === null) return value;
  if (descriptor.pattern) {
    const match = String(value).match(new RegExp(descriptor.pattern));
    value = match ? (match[1] ?? match[0]) : undefined;
  }
  if (descriptor.replace) {
    const spec = descriptor.replace;
    if (Array.isArray(spec) && spec.length >= 2) value = String(value).replace(new RegExp(spec[0], spec[2] ?? 'g'), spec[1]);
    else if (spec && typeof spec === 'object' && spec.from !== undefined) {
      value = String(value).replace(new RegExp(spec.from, spec.flags ?? 'g'), spec.to ?? '');
    }
  }
  if (descriptor.trim !== false && typeof value === 'string') value = value.trim();
  return value;
}

/**
 * Deterministically extract fields from a page.
 *
 * @param {import('playwright-core').Page} page
 * @param {Record<string, any>} schema
 * @param {Record<string, any>} pageData parsed page data (meta/jsonLd/title)
 */
export async function extractDeterministic(page, schema, pageData = {}) {
  const { fields } = normalizeSchema(schema);
  const data = {};
  const status = {};
  const warnings = [];
  const missing = [];
  const meta = pageData.meta ?? {};
  const jsonLd = pageData.jsonLd ?? [];
  const url = pageData.url ?? page.url();
  const title = pageData.title ?? (await page.title().catch(() => ''));

  for (const field of fields) {
    const descriptor = field.descriptor ?? {};
    let value;
    let source = null;

    try {
      if (descriptor.const !== undefined) {
        value = descriptor.const;
        source = 'const';
      }
      if (value === undefined && (descriptor.from === undefined || descriptor.from === 'dom') && descriptor.selector) {
        value = await domExtract(page, descriptor);
        if (value !== undefined) source = 'dom';
      }
      if (value === undefined && descriptor.selectors && (descriptor.from === undefined || descriptor.from === 'dom')) {
        value = await domExtract(page, descriptor);
        if (value !== undefined) source = 'dom';
      }
      if (value === undefined && (descriptor.from === undefined || descriptor.from === 'jsonld')) {
        const path = descriptor.jsonldPath ?? (typeof descriptor.jsonld === 'string' ? descriptor.jsonld : undefined);
        const usePath = descriptor.jsonld === true || typeof descriptor.jsonld === 'string' ? path : undefined;
        const found = findJsonLdValue(jsonLd, descriptor.jsonldKey ?? field.name, usePath);
        if (found.value !== undefined) {
          value = found.value;
          source = 'jsonld';
        }
      }
      if (value === undefined && descriptor.fallback !== undefined) {
        const fallback = descriptor.fallback;
        if (typeof fallback === 'string') {
          value = await domExtract(page, { selector: fallback });
        } else if (fallback && typeof fallback === 'object') {
          value = await domExtract(page, fallback);
          if (value === undefined && fallback.jsonldPath) {
            const found = findJsonLdValue(jsonLd, undefined, fallback.jsonldPath);
            if (found.value !== undefined) value = found.value;
          }
        }
        if (value !== undefined) source = 'fallback';
      }
      if (value === undefined) {
        const key = String(field.name).toLowerCase();
        if (COMMON_META_KEYS.includes(key)) {
          if (key === 'title') {
            value = title || undefined;
            if (value !== undefined) source = 'meta';
          } else if (key === 'url' || key === 'canonical') {
            value = (key === 'url' ? url : pageData.canonical) || undefined;
            if (value !== undefined) source = 'meta';
          } else if (meta[key] !== undefined) {
            value = meta[key];
            source = 'meta';
          } else if (key === 'image') {
            value = meta['og:image'] ?? meta['twitter:image'] ?? pageData.favicon;
            if (value !== undefined) source = 'meta';
          } else if (key === 'published' || key === 'date') {
            value = meta['article:published_time'] ?? meta.date ?? meta.datePublished;
            if (value !== undefined) source = 'meta';
          } else if (key === 'author') {
            value = meta.author ?? meta['article:author'];
            if (value !== undefined) source = 'meta';
          } else if (key === 'description') {
            value = meta.description ?? meta['og:description'] ?? pageData.description;
            if (value !== undefined) source = 'meta';
          }
        }
      }
      if (value === undefined) {
        const key = String(field.name).toLowerCase();
        const found = findJsonLdValue(jsonLd, key);
        if (found.value !== undefined) {
          value = found.value;
          source = 'jsonld';
        }
      }
      if (value === undefined && descriptor.default !== undefined) {
        value = descriptor.default;
        source = 'default';
      }
      if (value !== undefined) {
        value = applyPattern(value, descriptor);
        value = coerce(value, descriptor.type ?? (Array.isArray(value) ? 'array' : undefined), descriptor);
        if (value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) {
          data[field.name] = value;
          status[field.name] = { source, type: descriptor.type ?? typeof value };
          continue;
        }
      }
    } catch (error) {
      warnings.push({ field: field.name, error: String(error?.message ?? error) });
    }

    if (descriptor.default !== undefined) {
      data[field.name] = descriptor.default;
      status[field.name] = { source: 'default' };
    } else {
      missing.push(field.name);
      status[field.name] = { source: null, missing: true };
    }
  }

  return { data, status, missing, warnings, fields };
}

/** Coerce the whole LLM result against the schema's declared types. */
export function coerceResult(value, schema) {
  const { fields } = normalizeSchema(schema);
  const result = {};
  for (const field of fields) {
    let item = value?.[field.name];
    if (item === undefined) continue;
    item = coerce(item, field.descriptor.type, field.descriptor);
    if (item !== undefined && item !== null) result[field.name] = item;
  }
  return result;
}

/** Build a compact, bounded page representation for the LLM prompt. */
export function buildLlmInput({ url, title, description, meta, jsonLd, text, html, maxChars = 24_000 }) {
  const parts = [];
  parts.push(`URL: ${url}`);
  parts.push(`TITLE: ${title}`);
  if (description) parts.push(`DESCRIPTION: ${description}`);
  const metaPairs = Object.entries(meta ?? {})
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .slice(0, 40)
    .map(([key, value]) => `${key}=${String(value).slice(0, 300)}`);
  if (metaPairs.length > 0) parts.push(`META:\n${metaPairs.join('\n')}`);
  if (jsonLd?.length) parts.push(`JSON-LD:\n${JSON.stringify(jsonLd).slice(0, 8_000)}`);
  if (text) parts.push(`TEXT:\n${text}`);
  if (html) parts.push(`HTML:\n${String(html).slice(0, 12_000)}`);
  return parts.join('\n\n').slice(0, Math.max(2_000, Number(maxChars) || 24_000));
}

function stripJsonFences(text) {
  let value = String(text ?? '').trim();
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) value = fenced[1].trim();
  const start = value.search(/[{[]/);
  if (start > 0) value = value.slice(start);
  const lastObject = value.lastIndexOf('}');
  const lastArray = value.lastIndexOf(']');
  const end = Math.max(lastObject, lastArray);
  if (end >= 0 && end < value.length - 1) value = value.slice(0, end + 1);
  return value;
}

/**
 * Ask an OpenAI-compatible chat-completions endpoint for the missing fields.
 * @param {Record<string, any>} config LLM settings
 * @param {{schema: any, missing: string[], input: string, required: string[]}} request
 */
export async function llmExtract(config, request) {
  const baseUrl = String(config.baseUrl ?? '').replace(/\/+$/, '');
  if (!baseUrl || !config.model) throw new Error('LLM fallback is not configured (baseUrl and model are required)');
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const fieldHints = request.fields
    .map((field) => {
      const bits = [`- ${field.name}`];
      if (field.descriptor.type) bits.push(`type=${field.descriptor.type}`);
      if (field.descriptor.description) bits.push(`description=${field.descriptor.description}`);
      if (field.descriptor.selector) bits.push(`hint selector=${field.descriptor.selector}`);
      return bits.join(' ');
    })
    .join('\n');
  const system = [
    'You extract structured data from web page content.',
    'Return ONLY a JSON object. Do not add prose or markdown fences.',
    'Use null for values that are not present. Keep the exact field names from the schema.',
    'The schema:',
    JSON.stringify(request.schema, null, 2),
    'Fields that deterministic extraction could not fill:',
    fieldHints || request.missing.join(', '),
  ].join('\n');
  const user = `Page content:\n${request.input}`;
  const maxTokens = Number(config.maxTokens ?? 4_096);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      temperature: Number(config.temperature ?? 0),
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(Number(config.timeoutMs ?? 60_000)),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`LLM request failed with HTTP ${res.status}: ${raw.slice(0, 500)}`);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error('LLM endpoint returned invalid JSON');
  }
  const content = payload?.choices?.[0]?.message?.content ?? payload?.content ?? payload?.output_text ?? '';
  const text = Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : content;
  if (!text) throw new Error('LLM response has no content');
  try {
    return JSON.parse(stripJsonFences(text));
  } catch {
    throw new Error('LLM response is not valid JSON');
  }
}

/**
 * Extract schema fields with deterministic sources plus an optional LLM fill.
 *
 * @param {import('playwright-core').Page} page
 * @param {Record<string, any>} schema
 * @param {{pageData?: Record<string, any>, llmFallback?: boolean, llm?: Record<string, any>, mode?: 'fill'|'off'}} [options]
 */
export async function extractPage(page, schema, options = {}) {
  const { fields } = normalizeSchema(schema);
  const pageData = options.pageData ?? {};
  const deterministic = await extractDeterministic(page, schema, pageData);
  const result = {
    ok: true,
    url: pageData.url ?? page.url(),
    title: pageData.title ?? (await page.title().catch(() => '')),
    extractedAt: new Date().toISOString(),
    mode: options.mode ?? 'hybrid',
    data: { ...deterministic.data },
    fields: deterministic.status,
    missing: [...deterministic.missing],
    sources: {
      dom: Object.values(deterministic.status).filter((item) => item.source === 'dom').length,
      jsonld: Object.values(deterministic.status).filter((item) => item.source === 'jsonld').length,
      meta: Object.values(deterministic.status).filter((item) => ['meta', 'fallback', 'const', 'default'].includes(item.source)).length,
      llm: 0,
    },
    llm: { used: false, reason: null },
    warnings: deterministic.warnings,
  };
  const useLlm = options.llmFallback !== false && options.mode !== 'dom' && options.mode !== 'jsonld';
  if (result.missing.length === 0) return result;
  if (!useLlm) {
    result.llm.reason = 'LLM fallback disabled';
    return result;
  }
  if (!options.llm?.baseUrl || !options.llm?.model) {
    result.llm.reason = 'LLM fallback is not configured';
    return result;
  }
  try {
    const input = buildLlmInput({
      url: result.url,
      title: result.title,
      description: pageData.description,
      meta: pageData.meta,
      jsonLd: pageData.jsonLd,
      text: pageData.text,
      html: options.html,
      maxChars: options.llm.maxInputChars,
    });
    const extracted = await llmExtract(options.llm, {
      schema,
      fields,
      missing: result.missing,
      required: fields.filter((field) => field.required).map((field) => field.name),
      input,
    });
    const coerced = coerceResult(extracted ?? {}, schema);
    let filled = 0;
    for (const name of result.missing) {
      if (coerced[name] !== undefined && coerced[name] !== null && coerced[name] !== '') {
        result.data[name] = coerced[name];
        result.fields[name] = { source: 'llm', type: typeof coerced[name] };
        filled += 1;
      }
    }
    result.missing = result.missing.filter((name) => !(name in result.data));
    result.sources.llm = filled;
    result.llm = { used: true, model: options.llm.model, filled, error: null, reason: null };
  } catch (error) {
    result.llm = { used: true, model: options.llm.model, filled: 0, error: String(error?.message ?? error), reason: 'error' };
    result.warnings.push({ part: 'llm', error: String(error?.message ?? error) });
  }
  return result;
}
