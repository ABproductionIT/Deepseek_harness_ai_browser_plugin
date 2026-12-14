import fs from 'node:fs';
import path from 'node:path';
import { pipeline, env } from '@xenova/transformers';
import ort from 'onnxruntime-web';
import sharp from 'sharp';
import { ROOT } from './config.js';

const LABELS_FILE = 'places365/categories_places365.txt';
const YOLOS_ID = 'Xenova/yolos-tiny';
const PLACES_MODEL = 'places365/places_fp16.onnx';

function iou(a, b) {
  const x1 = Math.max(a.xmin, b.xmin);
  const y1 = Math.max(a.ymin, b.ymin);
  const x2 = Math.min(a.xmax, b.xmax);
  const y2 = Math.min(a.ymax, b.ymax);
  const intersection = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a.xmax - a.xmin) * Math.max(0, a.ymax - a.ymin);
  const areaB = Math.max(0, b.xmax - b.xmin) * Math.max(0, b.ymax - b.ymin);
  return intersection / (areaA + areaB - intersection || 1);
}

function nms(items, threshold = 0.5) {
  const kept = [];
  for (const item of [...items].sort((a, b) => b.score - a.score)) {
    if (kept.some((other) => other.label === item.label && iou(other.box, item.box) > threshold)) continue;
    kept.push(item);
  }
  return kept;
}

function cleanPlaceLabel(category) {
  return String(category ?? '')
    .replace(/^\/[a-z]\//, '')
    .replace(/_/g, ' ');
}

/**
 * Local vision. Everything runs on this machine:
 *  - YOLOS-tiny (ONNX quantized, bundled) for COCO object detection;
 *  - Places365 ResNet18 (ONNX fp16, bundled) for scene/place recognition;
 *  - no network calls and no cloud provider.
 */
export class VisionService {
  /** @param {ReturnType<import('./config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.modelsDir = config.modelsDir ?? path.join(config.dataDir, 'models');
    this.detectorPromise = null;
    this.sceneSessionPromise = null;
    this.sceneLabels = null;
    this.queue = Promise.resolve();
    this.visionIdleMs = Math.max(1000, Number(config.visionIdleMs ?? 60_000));
    this.idleTimer = null;
    this.active = 0;
    env.localModelPath = this.modelsDir;
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.cacheDir = path.join(config.dataDir, 'vision-cache');
    fs.mkdirSync(env.cacheDir, { recursive: true });
  }

  #clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #scheduleIdle() {
    this.#clearIdle();
    if (this.active > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.unload().catch(() => {});
    }, this.visionIdleMs);
    this.idleTimer.unref?.();
  }

  /** Report whether the local models are currently loaded. */
  status() {
    return {
      enabled: Boolean(this.detectorPromise || this.sceneSessionPromise),
      detectorLoaded: Boolean(this.detectorPromise),
      sceneLoaded: Boolean(this.sceneSessionPromise),
      active: this.active,
      idleMs: this.visionIdleMs,
    };
  }

  /** Load both models now (the agent can call this explicitly). */
  async enable() {
    this.#clearIdle();
    await Promise.all([this.#detector(), this.#sceneSession()]);
    this.#scheduleIdle();
    return this.status();
  }

  /**
   * Unload both ONNX runtimes/model sessions to free RAM. The next analysis
   * transparently reloads them. Also called automatically after idle.
   */
  async unload() {
    this.#clearIdle();
    await this.queue.catch(() => {});
    if (this.active > 0) {
      this.#scheduleIdle();
      return this.status();
    }
    const detector = this.detectorPromise;
    this.detectorPromise = null;
    try {
      const loaded = await detector;
      await loaded?.dispose?.();
    } catch {
      /* already unloaded */
    }
    const scene = this.sceneSessionPromise;
    this.sceneSessionPromise = null;
    try {
      const session = await scene;
      await session?.release?.();
    } catch {
      /* already unloaded */
    }
    return this.status();
  }

  async #detector() {
    if (!this.detectorPromise) {
      const modelPath = path.join(this.modelsDir, 'Xenova', 'yolos-tiny');
      if (!fs.existsSync(path.join(modelPath, 'onnx', 'model_quantized.onnx'))) {
        throw new Error(`YOLOS model not found at ${modelPath}`);
      }
      this.detectorPromise = pipeline('object-detection', YOLOS_ID, { quantized: true }).catch((error) => {
        this.detectorPromise = null;
        throw error;
      });
    }
    return this.detectorPromise;
  }

  #loadSceneLabels() {
    if (this.sceneLabels) return this.sceneLabels;
    const file = path.join(this.modelsDir, LABELS_FILE);
    const text = fs.readFileSync(file, 'utf8');
    this.sceneLabels = text
      .trim()
      .split('\n')
      .map((line) => cleanPlaceLabel(line.trim().split(/\s+/)[0]));
    return this.sceneLabels;
  }

  async #sceneSession() {
    if (!this.sceneSessionPromise) {
      const modelFile = path.join(this.modelsDir, PLACES_MODEL);
      if (!fs.existsSync(modelFile)) throw new Error(`Places365 model not found at ${modelFile}`);
      ort.env.wasm.wasmPaths = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist') + path.sep;
      // Node's Web Worker cannot load the blob URL used by ORT's multi-thread path.
      ort.env.wasm.numThreads = 1;
      this.sceneSessionPromise = ort.InferenceSession.create(fs.readFileSync(modelFile), {
        executionProviders: ['wasm'],
      }).catch((error) => {
        this.sceneSessionPromise = null;
        throw error;
      });
    }
    return this.sceneSessionPromise;
  }

  async #detectObjects(imagePath, threshold) {
    const detector = await this.#detector();
    const raw = await detector(imagePath, { threshold, percentage: true });
    const items = raw
      .map((item) => ({
        label: item.label,
        score: Number(item.score),
        box: item.box,
      }))
      .filter((item) => item.box && Number.isFinite(item.score));
    return nms(items, 0.5);
  }

  async #detectScene(imagePath, topk) {
    const session = await this.#sceneSession();
    const labels = this.#loadSceneLabels();
    const { data: rgb } = await sharp(imagePath)
      .rotate()
      .flatten({ background: '#fff' })
      .resize(256, 256, { fit: 'cover' })
      .extract({ left: 16, top: 16, width: 224, height: 224 })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    const pixels = 224 * 224;
    const input = new Float32Array(pixels * 3);
    for (let i = 0; i < pixels; i++) {
      input[i] = (rgb[i * 3] / 255 - mean[0]) / std[0];
      input[pixels + i] = (rgb[i * 3 + 1] / 255 - mean[1]) / std[1];
      input[2 * pixels + i] = (rgb[i * 3 + 2] / 255 - mean[2]) / std[2];
    }
    const tensor = new ort.Tensor('float32', input, [1, 3, 224, 224]);
    const output = await session.run({ [session.inputNames[0]]: tensor });
    const logits = output[session.outputNames[0]].data;
    const max = Math.max(...logits);
    const exps = Array.from(logits, (value) => Math.exp(value - max));
    const sum = exps.reduce((total, value) => total + value, 0) || 1;
    return exps
      .map((value, index) => ({ label: labels[index] ?? `class ${index}`, probability: value / sum }))
      .sort((a, b) => b.probability - a.probability)
      .slice(0, Math.max(1, topk));
  }

  /**
   * Detect objects and scene labels for one local image file.
   * @param {string} imagePath
   * @param {{threshold?: number, topk?: number, objects?: boolean, scene?: boolean}} [options]
   */
  async analyze(imagePath, options = {}) {
    const threshold = Math.min(0.95, Math.max(0.05, Number(options.threshold ?? 0.35)));
    const topk = Math.min(20, Math.max(1, Number(options.topk ?? 8)));
    const runInner = async () => {
      const started = Date.now();
      const warnings = [];
      const metadata = await sharp(imagePath).metadata().catch(() => null);
      const width = metadata?.width ?? null;
      const height = metadata?.height ?? null;
      let objects = [];
      let scene = [];
      if (options.objects !== false) {
        try {
          objects = await this.#detectObjects(imagePath, threshold);
        } catch (error) {
          warnings.push({ part: 'objects', error: String(error?.message ?? error) });
        }
      }
      if (options.scene !== false) {
        try {
          scene = await this.#detectScene(imagePath, topk);
        } catch (error) {
          warnings.push({ part: 'scene', error: String(error?.message ?? error) });
        }
      }
      const counts = {};
      for (const item of objects) counts[item.label] = (counts[item.label] ?? 0) + 1;
      const objectSummary = Object.entries(counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([label, count]) => `${label}${count > 1 ? ` ×${count}` : ''}`)
        .join(', ');
      const summary = [scene[0]?.label ? `scene: ${scene[0].label}` : '', objectSummary ? `objects: ${objectSummary}` : '']
        .filter(Boolean)
        .join(' · ');
      return {
        imagePath,
        width,
        height,
        objects: objects.map((item) => ({
          label: item.label,
          score: Math.round(item.score * 1000) / 1000,
          box: {
            xmin: item.box.xmin,
            ymin: item.box.ymin,
            xmax: item.box.xmax,
            ymax: item.box.ymax,
            x: width ? Math.round(item.box.xmin * width) : undefined,
            y: height ? Math.round(item.box.ymin * height) : undefined,
            width: width ? Math.round((item.box.xmax - item.box.xmin) * width) : undefined,
            height: height ? Math.round((item.box.ymax - item.box.ymin) * height) : undefined,
          },
        })),
        objectCounts: counts,
        scene: scene.map((item) => ({
          label: item.label,
          probability: Math.round(item.probability * 10000) / 10000,
        })),
        summary,
        detector: 'YOLOS-tiny (COCO, local ONNX)',
        sceneModel: 'Places365-ResNet18 (local ONNX)',
        elapsedMs: Date.now() - started,
        warnings,
      };
    };
    const run = async () => {
      this.#clearIdle();
      this.active += 1;
      try {
        return await runInner();
      } finally {
        this.active = Math.max(0, this.active - 1);
        if (this.active === 0) this.#scheduleIdle();
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}
