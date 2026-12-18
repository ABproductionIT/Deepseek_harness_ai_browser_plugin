# Google Chrome Instruments — Installation Guide

This guide explains how to install Google Chrome Instruments in DeepSeek Harness. It also explains how to install the archive and how to correct common problems.

This document is written in Simplified Technical English (ASD-STE100 style).

Version 1.4.0.

## Requirements

- DeepSeek Harness (DSH) with the `plugin_manager` tool.
- Node.js 20.11 or later.
- Google Chrome or Chromium.
- `pnpm` in `PATH` for installation from GitHub.
- An internet connection for the first installation.

The repository contains the local vision models. The installation does not download the models separately.

## Install from GitHub

1. Give your DSH agent this URL:

   <https://github.com/ABproductionIT/Deepseek_harness_ai_browser_plugin>

2. Tell the agent to install the plugin.
3. The agent calls this tool:

   ```text
   plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
   ```

4. DSH runs `pnpm` and downloads the package dependencies.
5. DSH shows a build-script question for `sharp`, `tesseract.js`, and `protobufjs`. Select **Allow these scripts and retry**. This is a standard pnpm protection. The installation continues after the approval.
6. Restart DSH.
7. Open the Plugins page. The plugin title is **Google Chrome Instruments**. The list shows the Google Chrome icon.

Do not use `dsh plugin --profile web add github:ABproductionIT/Deepseek_harness_ai_browser_plugin` as the only installation step. This command downloads the package. It does not add the package to `dsh.profile.bundles`. Use `plugin_manager` or the Plugins page in the DSH Web interface to enable the bundle.

## Install from the archive

The archive contains the complete application. It also contains `node_modules` and the local models. It does not need an `npm install` step.

1. Unpack the archive:

   ```bash
   tar -xzf ai-browser-1.0.0.tar.gz
   cd ai-browser-1.0.0
   ```

2. Install the bundle with the DSH Plugin Manager. Use the repository root as the target. The root contains `package.json`, `index.js`, `plugin/`, and `models/`.

   ```text
   plugin_manager { action: "install_bundle", target: "/absolute/path/ai-browser-1.0.0" }
   ```

3. Restart DSH.
4. Check the Plugins page. The title is **Google Chrome Instruments**.

Do not move the `plugin/` directory without the root package. The Host plugin finds `bin/browserd.js` in the parent of `plugin/`. Keep the archive directory structure.

## Start the browser service manually

The plugin starts the browser service when it needs the service. You can also start the service directly:

```bash
node bin/browserd.js --port 9333 --warm
```

The default modes are:

- Chrome is hidden in the DSH panel. The plugin sets `headless: true`.
- Chrome uses a persistent profile in `.browserd/chrome-profile`.
- The service listens on `127.0.0.1:9333`.

Check the service:

```bash
curl -s http://127.0.0.1:9333/healthz
```

Open a page:

```bash
curl -s -X POST http://127.0.0.1:9333/v1/open \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com"}'
```

Stop Chrome without stopping the service:

```bash
curl -s -X POST http://127.0.0.1:9333/v1/shutdown
```

## First use

1. Restart DSH after the installation.
2. Open a chat.
3. Ask the agent to open a URL.
4. The agent uses a browser tool. The AI Browser tab opens in the current chat.
5. A click on a chat does not open the AI Browser tab.
6. Use the AI Browser tab to click, type, scroll, or take control of Chrome.
7. Ask the agent to close the browser. The agent uses `browser_shutdown`. This closes the tab and Chrome.

If the panel is closed, the next browser tool call opens it again for the current chat.

## Keep browser sessions across plugin updates

DSH replaces the plugin package directory when it updates a bundle. The default `dataDir` is inside that package. Cookies, Django sessions, and named profiles can be lost when the package is replaced.

Set `dataDir` to a stable directory outside the plugin package in the DSH profile patch:

```yaml
- id: aibrowser-chrome
  config:
    endpoint: http://127.0.0.1:9333
    autoStart: true
    headless: true
    dataDir: /home/USER/.dsh/aibrowser-data
```

The default Chrome profile is then `<dataDir>/chrome-profile`. Named profiles are under `<dataDir>/profiles/<name>/`.

## Configuration

The bundle sets the default endpoint and Chrome mode. To change a value, add an override with the same entry ID to the DSH profile patch.

```yaml
- id: aibrowser-chrome
  config:
    endpoint: http://127.0.0.1:9333
    autoStart: true
    headless: true
    chromePath: /usr/bin/google-chrome
    profileDir: /path/to/chrome-profile
    dataDir: /path/to/.browserd
    token: ""
```

The override replaces the complete `config` object. Include all required fields.

| Field | Default | Function |
|---|---|---|
| `endpoint` | `http://127.0.0.1:9333` | REST and MCP HTTP address. |
| `autoStart` | `true` | Start the browser service when the plugin loads. |
| `headless` | `true` | Hide the Chrome window. |
| `chromePath` | Auto-detected | Chrome or Chromium executable. |
| `profileDir` | `.browserd/chrome-profile` | Chrome user-data directory. |
| `dataDir` | `.browserd` | Service logs and data. |
| `token` | empty | Bearer token for the REST API. |
| `timeoutMs` | `180000` | Tool call timeout. |

To inspect the active configuration:

```bash
dsh --profile web --dump-config | grep -n -A8 aibrowser
```

## Data locations

| Path | Contents |
|---|---|
| `pages/` | Source files and metadata. |
| `screenshots/` | Screenshots. |
| `downloads/` | Downloads. |
| `images/` | Downloaded images. |
| `scrapes/` | Page packages. |
| `.browserd/browserd.log` | Browser service log. |
| `.browserd/chrome.log` | Chrome log. |
| `.browserd/chrome-profile/` | Default Chrome user data, cookies, and sessions. |
| `.browserd/profiles/<name>/` | Named profile user data. A named profile can run at the same time as the default profile or another named profile. |

## Uninstall

1. Remove the plugin from DSH. Use the Plugins page, or use this tool:

   ```text
   plugin_manager { action: "remove_bundle", target: "@aibrowser/dsh-browser" }
   ```

2. Restart DSH.
3. Optional: remove the local data directory `.browserd/` and the output directories `pages/`, `screenshots/`, `downloads/`, `images/`, and `scrapes/`.

The plugin profile can contain browser sessions. Remove the profile directory if you do not need these sessions.

## Troubleshooting

### The Plugins page does not show Google Chrome Instruments

- Confirm that `plugin_manager` installed the bundle.
- Confirm that the bundle is enabled in the DSH profile.
- Restart DSH after the installation.
- Do not enable a manual `file://` entry and the bundle at the same time. Two entries can register the same tool names.

### Installation stops at the build-script question

- Read the pending package names.
- Select **Allow these scripts and retry**.
- If the installation still fails, check the pnpm log in the DSH profile.

### The panel does not open when the agent uses a browser tool

- Restart the complete DSH Web process. A page reload does not restart the browser service.
- Confirm that the plugin version is 1.0.0 or later.
- Confirm that the browser service is at the configured endpoint.
- Confirm that the browser tool call succeeded.

### Chrome does not start

- Read `.browserd/chrome.log`.
- Set `chromePath` to the correct Chrome or Chromium executable.
- Set `CHROME_PATH` in the environment.
- Try `--no-sandbox` if the operating system blocks the Chrome sandbox.
- On Linux, check that `DISPLAY` is set if you set `headless: false`.

### The port is in use

- Use a different service port and CDP port:

  ```bash
  node bin/browserd.js --port 9343 --cdp-port 9344
  ```

- Update `endpoint` in the DSH plugin configuration.
- Update `aibrowser.liveUrl` in the DSH console if the client uses a custom live address.

### Chrome shows a certificate warning

- Open the AI Browser panel.
- Select **Advanced**.
- Select **Proceed to the site (unsafe)**.
- Continue the task. Chrome keeps the exception in the active profile.

### A CAPTCHA image or slider appears

- Use the AI Browser panel.
- Complete the challenge yourself.
- Call `browser_captcha` with `action: "wait"`.
- The service does not solve image challenges or slider challenges automatically.

### A local vision request is slow on the first call

- The first call loads the models.
- Later calls use the loaded models.
- The models unload after 60 seconds without use.
- Set `BROWSERD_VISION_IDLE_MS` to change the delay.

## Test the installation

From a source checkout:

```bash
node test/e2e.mjs
node test/scrape.mjs
node test/vision.mjs
node test/mcp-client.mjs
```

The default test service uses port 9333. To use a different service:

```bash
BROWSERD_PORT=9345 node test/human-mouse.mjs
BROWSERD_PORT=9345 node test/captcha-demo.mjs
```

## Support files

- [README.md](README.md) — feature and API reference.
- [plugin/README.md](plugin/README.md) — DSH plugin notes.
- `models/README.md` — model sources and licenses.
