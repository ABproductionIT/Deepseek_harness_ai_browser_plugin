import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from '@joplin/turndown-plugin-gfm';

function turndown() {
  const service = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
  });
  service.use(gfm);
  service.remove(['script', 'style', 'noscript', 'svg', 'canvas', 'template']);
  return service;
}

function cleanHtml(html, url) {
  let document;
  try {
    ({ document } = parseHTML(String(html ?? '')));
  } catch {
    return { document: null, html: String(html ?? '') };
  }
  if (url) {
    try {
      document.baseURI = url;
      if (document.head && !document.querySelector('base')) {
        const base = document.createElement('base');
        base.href = url;
        document.head.prepend(base);
      }
    } catch {
      /* best effort */
    }
  }
  for (const element of document.querySelectorAll('script, style, noscript, svg, canvas, template, nav, footer, aside')) {
    element.remove();
  }
  return { document, html: document.documentElement?.outerHTML ?? String(html ?? '') };
}

/**
 * Readability article + Markdown. Works on already-rendered DOM or raw HTML.
 * Returns a full-page Markdown fallback if Readability finds no article.
 */
export function extractContent(html, url) {
  const prepared = cleanHtml(html, url);
  const document = prepared.document;
  let article = null;
  if (document) {
    try {
      article = new Readability(document, { charThreshold: 120 }).parse();
    } catch {
      article = null;
    }
  }
  const markdownService = turndown();
  let fullMarkdown = '';
  try {
    const fullDocument = parseHTML(String(html ?? '')).document;
    for (const element of fullDocument.querySelectorAll('script, style, noscript, svg, canvas, template')) {
      element.remove();
    }
    fullMarkdown = markdownService.turndown(fullDocument.body?.innerHTML ?? String(html ?? ''));
  } catch {
    fullMarkdown = '';
  }
  const contentHtml = article?.content ?? prepared.html;
  let articleMarkdown = '';
  try {
    articleMarkdown = markdownService.turndown(contentHtml);
  } catch {
    articleMarkdown = '';
  }
  const textContent = String(article?.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
  return {
    title: article?.title || undefined,
    byline: article?.byline || undefined,
    excerpt: article?.excerpt || undefined,
    siteName: article?.siteName || undefined,
    lang: article?.lang || undefined,
    publishedTime: article?.publishedTime || undefined,
    length: article?.length ?? textContent.length,
    textContent,
    articleHtml: article?.content ?? null,
    markdown: articleMarkdown || fullMarkdown,
    fullMarkdown,
    readability: Boolean(article),
  };
}
