import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tesseract = require('tesseract.js');

/**
 * OCR with bundled Tesseract language data. English, Russian and Armenian are
 * installed by default; additional `@tesseract.js-data/<code>` packages are
 * picked up automatically. If a requested language is not installed locally,
 * tesseract.js falls back to its normal download path.
 */
export class OcrService {
  /** @param {ReturnType<import('./config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.tessdataDir = path.join(config.dataDir, 'tessdata');
    this.cacheDir = path.join(config.dataDir, 'ocr-cache');
    this.worker = null;
    this.workerLang = null;
    this.queue = Promise.resolve();
    this.terminated = false;
  }

  #packageFor(code) {
    try {
      return require(`@tesseract.js-data/${code}`);
    } catch {
      return null;
    }
  }

  async #prepare(langs) {
    const codes = [...new Set(String(langs).split('+').map((code) => code.trim()).filter(Boolean))];
    const packages = codes.map((code) => ({ code, pkg: this.#packageFor(code) }));
    if (!packages.every((item) => item.pkg)) return { langPath: null, gzip: true, missing: packages.filter((item) => !item.pkg).map((item) => item.code) };
    fs.mkdirSync(this.tessdataDir, { recursive: true });
    for (const { code, pkg } of packages) {
      const source = path.join(pkg.langPath, `${code}.traineddata.gz`);
      const target = path.join(this.tessdataDir, `${code}.traineddata.gz`);
      if (fs.existsSync(source) && !fs.existsSync(target)) {
        await fsp.copyFile(source, target);
      }
    }
    return { langPath: this.tessdataDir, gzip: true, missing: [] };
  }

  async #ensureWorker(langs) {
    if (this.worker && this.workerLang === langs) return this.worker;
    if (this.worker) {
      await this.worker.terminate().catch(() => {});
      this.worker = null;
      this.workerLang = null;
    }
    const prepared = await this.#prepare(langs);
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const options = {
      cachePath: this.cacheDir,
      gzip: prepared.gzip,
      ...(prepared.langPath ? { langPath: prepared.langPath } : {}),
    };
    this.worker = await tesseract.createWorker(langs, tesseract.OEM.LSTM_ONLY, options);
    this.workerLang = langs;
    return this.worker;
  }

  /**
   * Recognize text in an image buffer. Calls are serialized so one worker is
   * reused, and a change of language recreates it lazily.
   */
  async recognize(buffer, { lang = this.config.ocrLang ?? 'eng+rus+hye', psm } = {}) {
    const requested = String(lang || this.config.ocrLang || 'eng+rus+hye');
    const run = async () => {
      const worker = await this.#ensureWorker(requested);
      if (psm !== undefined && psm !== null && psm !== '') {
        await worker.setParameters({ tessedit_pageseg_mode: String(psm) });
      }
      const result = await worker.recognize(buffer, {}, { text: true, blocks: true });
      const data = result.data ?? {};
      const lines = [];
      for (const block of data.blocks ?? []) {
        for (const paragraph of block.paragraphs ?? []) {
          for (const line of paragraph.lines ?? []) {
            lines.push({
              text: String(line.text ?? '').trim(),
              confidence: Math.round(Number(line.confidence) || 0),
              bbox: line.bbox,
            });
            if (lines.length >= 500) break;
          }
          if (lines.length >= 500) break;
        }
        if (lines.length >= 500) break;
      }
      return {
        text: String(data.text ?? '').replace(/\r/g, '').trim(),
        confidence: Math.round(Number(data.confidence) || 0),
        lines,
        lang: requested,
        psm: psm ?? undefined,
        engine: 'tesseract.js',
      };
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    const result = await next;
    return { ...result, createdAt: new Date().toISOString() };
  }

  async terminate() {
    this.terminated = true;
    if (this.worker) {
      await this.worker.terminate().catch(() => {});
      this.worker = null;
      this.workerLang = null;
    }
  }
}
