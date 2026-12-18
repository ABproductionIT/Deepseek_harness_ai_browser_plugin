import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { safeFilename } from './util.js';

const SKIP_NAMES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'GrShaderCache',
  'DawnCache',
  'Crash Reports',
  'BrowserMetrics',
  'component_crx_cache',
  'extensions_crx_cache',
  'OptimizationGuideOnDeviceModel',
  'OptimizationHints',
  'Safe Browsing',
  'Media Cache',
  'CacheStorage',
  'ScriptCache',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  'LOG',
  'LOG.old',
  'DevToolsActivePort',
  'chrome_debug.log',
  'Last Version',
  'Last Browser',
  'First Run',
]);

function looksLikeProfileDir(dir) {
  return (
    !fs.existsSync(path.join(dir, 'Default')) &&
    ['Preferences', 'Cookies', 'Login Data', 'Web Data', 'History'].some((name) =>
      fs.existsSync(path.join(dir, name)),
    )
  );
}

function shouldCopy(sourceRoot, source) {
  const relative = path.relative(sourceRoot, source);
  if (!relative) return true;
  const parts = relative.split(path.sep);
  if (parts.some((part) => SKIP_NAMES.has(part))) return false;
  if (parts.includes('Service Worker') && parts.some((part) => part === 'CacheStorage' || part === 'ScriptCache')) {
    return false;
  }
  return true;
}

async function treeStats(dir) {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += (await fsp.stat(entryPath)).size;
        } catch {
          /* ignore unreadable */
        }
      }
    }
  }
  return { files, bytes };
}

/**
 * Generic Chrome/Chromium profile management. Nothing here is tied to a
 * particular account or provider: a profile is just a Chrome user-data-dir
 * (cookies, localStorage, IndexedDB, history, logins, extensions).
 */
export class ProfileManager {
  /** @param {ReturnType<import('./config.js').loadConfig>} config */
  constructor(config) {
    this.config = config;
    this.defaultDir = config.profileDir;
    this.profilesDir = path.join(config.dataDir, 'profiles');
    this.stateFile = path.join(config.dataDir, 'profile-state.json');
    fs.mkdirSync(this.profilesDir, { recursive: true });
    this.state = this.#readState();
    this.active = this.#validName(this.state.profile) || 'default';
    const activeDir = this.dirFor(this.active);
    if (this.active !== 'default') {
      fs.mkdirSync(activeDir, { recursive: true });
      config.profileDir = activeDir;
    } else {
      config.profileDir = this.defaultDir;
    }
  }

  #readState() {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      return { profile: 'default' };
    }
  }

  #writeState() {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify({ profile: this.active }, null, 2));
  }

  #validName(name) {
    const cleaned = safeFilename(String(name ?? ''), '');
    if (!cleaned || cleaned !== String(name) || cleaned === 'default') return null;
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cleaned) ? cleaned : null;
  }

  validateName(name) {
    if (!String(name ?? '').trim()) throw new Error('profile name is required');
    const valid = this.#validName(name);
    if (!valid) {
      throw new Error('profile name must match [A-Za-z0-9][A-Za-z0-9._-]{0,63} and must not be "default"');
    }
    return valid;
  }

  dirFor(name) {
    if (!name || name === 'default') return this.defaultDir;
    return path.join(this.profilesDir, this.validateName(name));
  }

  current() {
    return { name: this.active, path: this.dirFor(this.active), default: this.active === 'default' };
  }

  /**
   * Resolve a profile name for a browser operation. An omitted name means the
   * current profile. The name "default" is the original default profile, not
   * an alias for the current selection.
   * @param {string|null|undefined} name
   * @param {{create?: boolean}} [options]
   */
  resolve(name, { create = false } = {}) {
    if (name === undefined || name === null || name === '') return this.current();
    const requested = String(name);
    if (requested === 'default') {
      return { name: 'default', path: this.defaultDir, default: true };
    }
    const valid = this.validateName(requested);
    const dir = this.dirFor(valid);
    if (create) fs.mkdirSync(dir, { recursive: true });
    return { name: valid, path: dir, default: false };
  }

  list() {
    const entries = [];
    const push = (name, dir) => {
      entries.push({
        name,
        path: dir,
        current: name === this.active,
        exists: fs.existsSync(dir),
        isDefault: name === 'default',
      });
    };
    push('default', this.defaultDir);
    try {
      for (const item of fs.readdirSync(this.profilesDir, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        if (!this.#validName(item.name)) continue;
        push(item.name, path.join(this.profilesDir, item.name));
      }
    } catch {
      /* empty */
    }
    return { current: this.current(), profiles: entries };
  }

  create(name) {
    const valid = this.validateName(name);
    const dir = this.dirFor(valid);
    fs.mkdirSync(dir, { recursive: true });
    return { name: valid, path: dir, created: true };
  }

  use(name) {
    if (name === 'default') {
      this.active = 'default';
      this.config.profileDir = this.defaultDir;
      this.#writeState();
      return this.current();
    }
    const valid = this.validateName(name);
    const dir = this.dirFor(valid);
    fs.mkdirSync(dir, { recursive: true });
    this.active = valid;
    this.config.profileDir = dir;
    this.#writeState();
    return this.current();
  }

  /**
   * Import a generic Chrome/Chromium profile. `sourceDir` may be a full
   * user-data-dir (contains Default/) or a single profile dir (contains
   * Cookies/Preferences directly). Caches and singleton locks are skipped.
   */
  async import(sourceDir, name, { force = false } = {}) {
    const valid = this.validateName(name);
    const rawSource = String(sourceDir ?? '');
    const source = path.resolve(
      rawSource.startsWith('~') ? path.join(os.homedir(), rawSource.slice(1)) : rawSource,
    );
    if (!fs.existsSync(source)) throw new Error(`profile source not found: ${source}`);
    const target = this.dirFor(valid);
    if (fs.existsSync(target)) {
      if (!force) throw new Error(`profile "${valid}" already exists: ${target}`);
      await fsp.rm(target, { recursive: true, force: true });
    }
    fs.mkdirSync(target, { recursive: true });

    const profileOnly = looksLikeProfileDir(source);
    const root = profileOnly ? path.dirname(source) : source;
    const destination = profileOnly ? path.join(target, 'Default') : target;
    const running = fs.existsSync(path.join(root, 'SingletonLock')) || fs.existsSync(path.join(root, 'lockfile'));
    await fsp.cp(source, destination, {
      recursive: true,
      filter: (src) => shouldCopy(source, src),
      force: true,
    });
    if (profileOnly) {
      for (const nameToCopy of ['Local State', 'First Run']) {
        const file = path.join(root, nameToCopy);
        if (fs.existsSync(file)) {
          await fsp.copyFile(file, path.join(target, nameToCopy)).catch(() => {});
        }
      }
    }
    const stats = await treeStats(target);
    return {
      name: valid,
      path: target,
      source,
      profileOnly,
      runningWhileCopied: running,
      ...stats,
    };
  }

  async remove(name) {
    const valid = this.validateName(name);
    if (valid === this.active) throw new Error('cannot remove the active profile');
    const dir = this.dirFor(valid);
    await fsp.rm(dir, { recursive: true, force: true });
    return { removed: valid, path: dir };
  }
}
