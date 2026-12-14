#!/usr/bin/env node
/**
 * Google Chrome Instruments installer for an existing DeepSeek Harness profile.
 *
 * It checks the runtime, links the plugin entry into the profile patch layer,
 * and can start browserd for an immediate smoke test. Everything runs
 * locally; no npm install is required because node_modules ships in the archive.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'web' },
    'dsh-home': { type: 'string' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:9333' },
    start: { type: 'boolean' },
    'skip-deps': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  process.stdout.write(`Google Chrome Instruments installer

Usage: node install.mjs [options]

  --profile <name>     DSH profile to patch (default: web)
  --dsh-home <path>    DSH home directory (default: $DSH_HOME or ~/.dsh)
  --endpoint <url>     browserd address written into the plugin config
                       (default: http://127.0.0.1:9333)
  --start              also start browserd and wait for /healthz
  --skip-deps          fail instead of running "npm ci" if deps are missing
  -h, --help           show this help

What it does:
  1. checks Node.js >= 20.11 and that node_modules is usable;
  2. finds the DSH profile and adds a file:// plugin entry to its cordis.patch.yml;
  3. optionally starts browserd for one test;
  4. prints the next steps (restart dsh web, call browser_tabs).

Do not install the bundle and this manual entry at the same time: they both
register browser_* tool names.
`);
  process.exit(0);
}

function fail(message) {
  console.error(`\nОшибка: ${message}`);
  process.exit(1);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 11)) {
  fail(`нужен Node.js >= 20.11, сейчас ${process.versions.node}`);
}

const modules = ['playwright-core', '@modelcontextprotocol/sdk', 'zod'];
const missing = modules.filter((name) => !fs.existsSync(path.join(ROOT, 'node_modules', name)));
if (missing.length > 0) {
  if (values['skip-deps']) fail(`в node_modules нет: ${missing.join(', ')}`);
  console.log(`В node_modules нет ${missing.join(', ')} — запускаю npm ci --omit=dev...`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['ci', '--omit=dev'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) fail('npm ci не удался; распакуйте архив заново или установите зависимости вручную');
}

const chromeCandidates = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter(Boolean);
const chromePath = chromeCandidates.find((candidate) => {
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
});

console.log(`Google Chrome Instruments: ${ROOT}`);
console.log(`Node: ${process.versions.node}`);
if (chromePath) {
  console.log(`Chrome: ${chromePath}`);
} else {
  console.log('Chrome: не найден в стандартных путях — задайте CHROME_PATH перед запуском');
}

const dshHome = path.resolve(values['dsh-home'] ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'));
const patchPath = path.join(dshHome, 'profiles', values.profile, 'cordis.patch.yml');
if (!fs.existsSync(patchPath)) {
  fail(
    `профиль не найден: ${patchPath}\n` +
      `Один раз запустите "dsh web" (или "dsh --profile ${values.profile} --help"), затем повторите установку.`,
  );
}

const installArgs = [
  path.join(ROOT, 'scripts', 'install-dsh-plugin.mjs'),
  '--profile',
  values.profile,
  '--dsh-home',
  dshHome,
  '--endpoint',
  values.endpoint,
];
const install = spawnSync(process.execPath, installArgs, { stdio: 'inherit' });
if (install.status !== 0) process.exit(install.status ?? 1);

async function healthy() {
  try {
    const res = await fetch(`${values.endpoint.replace(/\/+$/, '')}/healthz`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

if (values.start) {
  if (await healthy()) {
    console.log(`browserd уже отвечает на ${values.endpoint}`);
  } else {
    let url;
    try {
      url = new URL(values.endpoint);
    } catch {
      fail(`неверный endpoint: ${values.endpoint}`);
    }
    if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      fail('--start работает только для локального endpoint (127.0.0.1/localhost)');
    }
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    const dataDir = path.join(ROOT, '.browserd');
    fs.mkdirSync(dataDir, { recursive: true });
    const logFd = fs.openSync(path.join(dataDir, 'browserd.log'), 'a');
    const child = spawn(
      process.execPath,
      [path.join(ROOT, 'bin', 'browserd.js'), '--port', port, '--warm'],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...process.env, BROWSERD_DATA_DIR: dataDir },
      },
    );
    child.unref();
    fs.closeSync(logFd);
    const deadline = Date.now() + 20_000;
    let up = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (await healthy()) {
        up = true;
        break;
      }
    }
    if (!up) {
      fail(`browserd не поднялся на ${values.endpoint}; смотрите ${path.join(dataDir, 'browserd.log')}`);
    }
    console.log(`browserd запущен: ${values.endpoint}`);
  }
}

console.log(`
Готово.

1. Перезапустите DeepSeek Harness:  dsh web
2. В новой сессии вызовите инструмент  browser_tabs  — он должен вернуть вкладки Chrome.
   Если инструментов нет, проверьте профиль:
     DSH_HOME=${dshHome} dsh --profile ${values.profile} --dump-config | grep -A4 aibrowser
3. Панель сервиса:  ${values.endpoint}
   Инструменты (27): browser_open, browser_navigate, browser_search, browser_captcha,
   browser_scrape, browser_crawl, browser_attach, browser_profiles, browser_sessions,
   browser_ocr, browser_vision, browser_snapshot, browser_source, browser_parse, browser_images,
   browser_download_image, browser_click, browser_type, browser_press, browser_scroll,
   browser_screenshot, browser_tabs, browser_close, browser_eval, browser_network,
   browser_console, browser_wait.
4. Документация: INSTALL.md и README.md рядом с этим скриптом.

Не включайте одновременно ручную запись aibrowser и bundle aibrowser-chrome.
`);
