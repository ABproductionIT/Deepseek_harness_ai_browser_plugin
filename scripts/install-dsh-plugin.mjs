#!/usr/bin/env node
/**
 * LEGACY fallback: add the AI_BROWSER plugin to a profile as an ad-hoc
 * file:// row. Prefer installing the plugin/ bundle through Plugin Manager
 * (`plugin_manager` install_bundle), which provides metadata and updates.
 *
 * The plugin is referenced by an absolute file: URL, so no npm/pnpm install is
 * required and the checkout can be used directly. The live web profile watches
 * this file (dsh-hmr); most harness versions pick the tools up without a
 * restart. If not, restart `dsh web`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'web' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:9333' },
    plugin: { type: 'string' },
    'dsh-home': { type: 'string' },
    'dry-run': { type: 'boolean' },
    force: { type: 'boolean' },
  },
});

const dshHome = path.resolve(values['dsh-home'] ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'));
const profileDir = path.join(dshHome, 'profiles', values.profile);
const patchFile = path.join(profileDir, 'cordis.patch.yml');
const pluginFile = path.resolve(values.plugin ?? path.join(import.meta.dirname, '..', 'plugin', 'index.js'));

if (!fs.existsSync(profileDir)) {
  console.error(`Profile not found: ${profileDir}`);
  console.error(`Create it first, for example: dsh ${values.profile}`);
  process.exit(1);
}
if (!fs.existsSync(pluginFile)) {
  console.error(`Plugin entry not found: ${pluginFile}`);
  process.exit(1);
}
if (!fs.existsSync(patchFile)) {
  fs.writeFileSync(patchFile, '[]\n');
}

const pluginUrl = pathToFileURL(pluginFile).href;
const existing = fs.readFileSync(patchFile, 'utf8');
const marker = '@aibrowser/dsh-browser';
if (existing.includes(marker) || existing.includes(pluginUrl) || /id:\s*aibrowser\b/.test(existing)) {
  console.log(`AI_BROWSER plugin is already present in ${patchFile}`);
  process.exit(0);
}

const block = `- insert:
    - id: aibrowser
      name: "${pluginUrl}"
      config:
        endpoint: ${values.endpoint}
`;

let next;
if (existing.trim() === '[]') {
  next = `# AI_BROWSER plugin: Chrome-based browsing tools\n${block}`;
} else {
  next = `${existing.replace(/\s*$/, '')}\n\n# AI_BROWSER plugin: Chrome-based browsing tools\n${block}`;
}

if (values['dry-run']) {
  console.log(`--- ${patchFile} (dry run) ---`);
  console.log(next);
  process.exit(0);
}

const backup = `${patchFile}.bak-${Date.now()}`;
fs.copyFileSync(patchFile, backup);
fs.writeFileSync(patchFile, next);
console.log(`Updated ${patchFile}`);
console.log(`Backup:   ${backup}`);
console.log(`Plugin:   ${pluginUrl}`);
console.log(`Endpoint: ${values.endpoint}`);
console.log('');
console.log('DSH HMR usually reloads the profile on this edit. If browser_* tools do not appear, restart `dsh web`.');
