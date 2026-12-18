# Google Chrome Instruments

Google Chrome Instruments is a plugin for DeepSeek Harness. It runs a real Google Chrome browser. It gives the agent tools for web research, scraping, and analysis. The plugin also adds a live Chrome view to the DSH right sidebar.

This document is written in Simplified Technical English (ASD-STE100 style).

Version 1.5.0.

## Features

- Real Google Chrome. The plugin uses an installed Chrome or Chromium, not an emulator.
- Local browser service. The service owns Chrome and connects to it over the DevTools Protocol (CDP).
- Full page collection. Save the source HTML, the live DOM, visible text, Markdown, and structured data.
- Site crawling. Follow links with depth, page, domain, and regular-expression limits.
- Local vision. Detect objects with YOLOS-tiny. Classify scenes with Places365. Run Tesseract OCR.
- Local OCR. Use the bundled English, Russian, and Armenian language data.
- Image tools. List images, download images, and capture screenshots of pages or elements.
- Profiles. Create, import, use, and remove Chrome user-data directories.
- Multi-profile tabs. Different tabs can use different Chrome profiles at the same time. Each profile has its own cookies and sessions. A batch job can run up to 6 tabs, one for each profile.
- Attach mode. Connect to another running Chrome through a CDP endpoint.
- Captcha support. Detect common captcha widgets. Click the checkbox through the live panel. Report image and slider challenges.
- Live panel. Use the AI Browser tab in the DSH right sidebar. It shows up to 6 Chrome tabs as a grid, an address bar, and the last 500 console logs with the source tab. Click, scroll, type, and take control of Chrome.
- No cloud dependency for vision or OCR. No account is required. No domain allow list is required.
- 31 tools. The tools use the `browser_*` name prefix.
- Schema extraction. Return JSON for a schema from CSS selectors, page metadata and JSON-LD, with an optional LLM fallback for missing fields.
- Agent logs. Write the agent's findings, missing items, and actions into the tab log tail with `browser_log`.
- Batch runner. Queue tasks, run 1-6 tabs in parallel, limit requests per domain, retry with backoff, checkpoint, resume, collect list→detail pages, save artifacts, export JSON/CSV and send webhooks.

## Requirements

- DeepSeek Harness (DSH) with the `plugin_manager` tool for a one-link installation.
- Node.js 20.11 or later.
- Google Chrome or Chromium.
- `pnpm` in `PATH` for installation from GitHub.
- An internet connection for the first installation. The repository contains the local vision models.

The plugin runs on Linux, macOS, and Windows. The test suite is verified on Linux. The Chrome path list also covers macOS and Windows.

## Install from GitHub

Give your DSH agent this repository URL:

<https://github.com/ABproductionIT/Deepseek_harness_ai_browser_plugin>

Then tell the agent to install the plugin. The agent calls:

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

DSH downloads the root package and installs its dependencies with `pnpm`. The root package contains the Host plugin, the client plugin, the browser service, and the local vision models.

During the first installation, DSH asks for permission to run the build scripts of `sharp`, `tesseract.js`, and `protobufjs`. This is a standard pnpm protection. Select **Allow these scripts and retry**. The installation then continues without other manual steps.

Do not use the `dsh plugin add` command as the only installation step. The command downloads the package. It does not add the bundle to `dsh.profile.bundles`. Use `plugin_manager` or the Plugins page in the DSH Web interface to enable the bundle.

After installation, restart DSH. The plugin title in the Plugins list is **Google Chrome Instruments**. The list shows the Google Chrome icon.

The shorter installation guide is in [INSTALL.md](INSTALL.md).

## Use the browser panel

The AI Browser tab is the live view of the browser service.

- The tab opens in the current chat only when the agent uses a browser tool in that chat.
- A click on a chat does not open the tab.
- If the agent uses a browser tool in another chat, the tab does not open in the current chat.
- A link in a chat opens the AI Browser tab and loads the link in Chrome.
- The plugin sets the built-in DSH iframe browser to disabled.
- If the browser panel is closed, the agent can open it again with the next browser tool call.
- The top half shows up to 6 Chrome tabs as a grid. The active tab is outlined. Use the tab header to select a tab.
- Each tab header shows `@<profile>` when the tab uses a named profile. A tab without this label uses the default profile.
- The bottom half shows the last 500 console messages, page errors, and agent log lines from all tabs. Each line starts with #N, which is the number of the tab in the grid row. A closed tab is shown as t<tab-id>.
- The address bar is always visible. Press Enter to load the URL in the selected tab.
- The panel does not use Back, Forward, Reload, or Open in new window buttons. Use the address bar and the agent tools instead.
- The tab sends clicks, wheel events, keys, and pointer movement to Chrome.
- If the agent is active, the panel shows **Take control**. Select it to control Chrome yourself.
- During manual control, each tab header shows a close button. Use it to close a tab.
- The agent can read recent tab closures with `browser_tabs`. Each closure includes `closedBy` (`user`, `agent`, `batch`, `session`, or `browser`). A manual close has `closedBy: "user"`.
- If the agent tries to use a tab that the user closed, it receives an error that states the tab was closed by the user.
- The Chrome window is hidden by default. Set `headless: false` in the plugin configuration to show it.
- The command **`browser_shutdown`** closes the AI Browser tab and all Chrome profiles.
- The command **`browser_close`** closes one Chrome tab and records an agent closure. It does not close the panel.
- The pane sets a local override for the live view URL. Use this key in the DSH console: `aibrowser.liveUrl`.

The panel uses the current chat session ID. It does not open in a stale sidebar session.

### Agent log lines

Use `browser_log` to add a line for a tab. The panel shows it with the tab number and an `agent/<level>` tag. Levels are `info`, `success` (found), `warning` (not found), `error`, and `action`. An optional `data` object is shown as compact JSON.

```text
browser_log { tabId: "t3", level: "success", message: "Found the price", data: { price: 1234.5 } }
browser_log { tabId: "t3", level: "warning", message: "Phone number not found" }
browser_log { tabId: "t3", level: "action", message: "Opened 3 tabs and waited for results" }
```

A log line does not change the active tab.

Tile screenshots, pointer-move checks, and wheel events keep the current active tab unchanged. A click on a tab header, or a click in a tab image, selects that tab. This prevents the grid refresh from moving the address bar to another tab.

## Tools

| Tool | Function |
|---|---|
| `browser_open` | Start Chrome or connect to it. Open a URL in a new tab. Use `profile` to select a profile. |
| `browser_navigate` | Load a URL in the current tab. Wait for the page to load. |
| `browser_search` | Search Google, Bing, or DuckDuckGo through the browser interface. Return structured results. |
| `browser_captcha` | Read the captcha status. Click the checkbox. Wait for a captcha to disappear. |
| `browser_scrape` | Save a page package: HTML, DOM, text, Markdown, parsed data, frames, shadow DOM, images, network data, cookies, and a screenshot. |
| `browser_crawl` | Follow page links with limits and filters. Save a package for each page. |
| `browser_extract` | Extract JSON for a schema via DOM, metadata, JSON-LD and optional LLM fallback. |
| `browser_batch` | Run and manage queued batch jobs with checkpoints, resume, artifacts and export. |
| `browser_attach` | Attach to, detach from, or check a Chrome CDP endpoint. |
| `browser_profiles` | List, create, use, import, or remove Chrome profiles. Select the default profile with `use`; more profiles can run at the same time. |
| `browser_sessions` | Save, list, restore, or delete a set of browser tabs. The saved tab records include their profiles. |
| `browser_ocr` | Run local Tesseract OCR on a screenshot, an element, or an image file. |
| `browser_vision` | Run local object detection and scene detection. Optionally add OCR. Use `action` to enable, disable, or check the models. |
| `browser_snapshot` | List visible interactive elements with stable references and page text. |
| `browser_source` | Return the source HTML, live DOM, or visible text. Save large output to a file. |
| `browser_parse` | Extract metadata, headings, links, tables, forms, JSON-LD, and main text. |
| `browser_images` | List image elements and CSS background images. Download them if requested. |
| `browser_download_image` | Download one image by index, URL, or CSS selector. |
| `browser_click` | Click an element by reference, CSS selector, text, or coordinates. |
| `browser_type` | Type text. Optionally submit, clear, or set the delay. |
| `browser_press` | Send a key, for example Enter, Tab, Escape, or Control+L. |
| `browser_scroll` | Scroll with the mouse wheel. |
| `browser_screenshot` | Capture a page, a full page, or an element. Add numbered labels if requested. |
| `browser_tabs` | List tabs, show the Chrome state, and report recent closures, including manual user closures. |
| `browser_close` | Close one Chrome tab as an agent action. The AI Browser panel stays open. |
| `browser_shutdown` | Close the AI Browser tab, close all Chrome profiles, and stop the browser service. |
| `browser_eval` | Evaluate JavaScript in the page and return JSON. |
| `browser_network` | Show requests, responses, status codes, headers, and captured bodies. |
| `browser_console` | Show console messages and page errors. |
| `browser_log` | Write an agent log line for a tab into the panel log tail. |
| `browser_wait` | Wait for a selector, text, URL fragment, network idle state, or a fixed delay. |

## Schema extraction and batch jobs

### Extract a schema

`browser_extract` accepts either a JSON Schema (properties can carry `x-extract` or `x-jsonld` hints) or a field map:

```json
{
  "title": { "selector": "h1" },
  "price": { "selector": ".price", "type": "number" },
  "sku": { "jsonld": "sku" },
  "summary": {}
}
```

The tool tries the DOM selector, page metadata and JSON-LD first. A field with no selector can still be found in JSON-LD by name. The remaining fields go to the configured LLM endpoint. The result contains `data`, `fields` (the source of each field), `missing`, `sources`, `llm`, and `warnings`. Modes: `dom` and `jsonld` are deterministic-only; `hybrid` (the default) allows the LLM.

Configure the LLM fallback with environment variables for the browser service:

```bash
BROWSERD_LLM_BASE_URL=https://api.deepseek.com/v1
BROWSERD_LLM_MODEL=deepseek-chat
BROWSERD_LLM_API_KEY=...
```

`BROWSERD_LLM_TIMEOUT_MS`, `BROWSERD_LLM_MAX_TOKENS`, and `BROWSERD_LLM_MAX_INPUT_CHARS` are optional. The endpoint must be OpenAI-compatible (`POST /chat/completions`). Without it, the tool still returns the deterministic result and lists the missing fields.

### Batch jobs

`browser_batch` runs jobs in the browser service. A job contains tasks (URLs), a concurrency limit (1-6, default 3), a per-domain rate limit, and retry settings. A task can set `profile`; a job-level `profile` is the default. These profiles isolate the browser sessions of the tasks.

```json
{
  "action": "create",
  "name": "catalog",
  "urls": ["https://example.com/a", "https://example.com/b"],
  "concurrency": 3,
  "schema": { "title": { "selector": "h1" } },
  "rateLimit": { "defaultRps": 1, "perDomain": { "example.com": { "requestsPerSecond": 0.5 } } },
  "maxAttempts": 3,
  "backoff": { "baseMs": 800, "factor": 2, "maxMs": 30000, "jitter": 0.2 }
}
```

Use `action: "status"` with `id` to read progress. Use `action: "stop"` then `action: "resume"` to continue. Completed tasks are not repeated, and each task keeps its profile. Use `action: "export"` with `format: "json"` or `"csv"`. Jobs are saved under `<data-dir>/jobs/<job-id>/`:

- `job.json` — job state and task checkpoints.
- `progress.jsonl` — one event per line (job/task/candidate/attempt).
- `results.jsonl` — one line per completed task.
- `artifacts/<task-id>/attempt-<n>/` — page bundles: `dom.html`, `source.html`, `text.txt`, `screenshot.png`, `network.json`, `xhr.json`, `manifest.json`, `page.extract.json`, and `errors.json` when the task fails.

A list→detail scenario uses one or more list URLs as tasks. It collects candidate links, optionally filters them, follows pagination, and extracts a detail schema for each candidate:

```json
{
  "action": "create",
  "url": "https://example.com/list?page=1",
  "scenario": {
    "type": "list-detail",
    "list": {
      "candidateSelector": "a.item",
      "textSelector": ".title",
      "filter": { "textMatches": "Sale", "urlMatches": "/item/" },
      "maxCandidates": 100,
      "pagination": { "nextSelector": "a.next", "maxPages": 5 }
    },
    "details": { "schema": { "title": { "selector": "h1" } } }
  }
}
```

Candidate selection and artifact options are in the tool parameter description. Captcha handling is enabled by default: a solvable checkbox is clicked, then the task retries. Blocked responses (HTTP 403/429/503 with challenge text) are retried with backoff. A browser/CDP failure restarts Chrome and retries the task. A stale result from an older run is discarded.

Add a webhook to receive `job.completed`, `job.failed`, `task.completed`, and `task.failed` events:

```json
{ "webhook": { "url": "https://example.com/hook", "events": ["job.completed"] } }
```

The REST API exposes the same jobs at `GET/POST /v1/jobs`, `GET/DELETE /v1/jobs/<id>`, `POST /v1/jobs/<id>/stop`, `POST /v1/jobs/<id>/resume`, and `GET /v1/jobs/<id>/export?format=json|csv`. `GET /v1/healthz` reports the service version.

## Common workflows

### Collect a page

1. Call `browser_open` with the page URL.
2. Call `browser_scrape` with the required collections.
3. Read the returned file paths. The package contains the source HTML, the DOM, the text, the Markdown, the parsed data, the network data, and the screenshot.

### Search and open a result

1. Call `browser_search` with the query and the engine.
2. Read the result URLs.
3. Call `browser_navigate` with a selected URL.
4. Call `browser_snapshot` to get element references.
5. Call `browser_click` with a reference.

If a captcha challenge occurs, read the `captchaType` and `captchaChallenge` fields. Use the AI Browser panel to complete an image or slider challenge. Then call `browser_captcha` with `action: "wait"`.

### Analyze an image

1. Call `browser_images` or `browser_download_image` to get an image file.
2. Call `browser_vision` with the image path.
3. Read the `objects`, `objectCounts`, `scene`, and `summary` fields.

The vision models load when the first vision request runs. They unload after 60 seconds without use. Use `browser_vision` with `action: "enable"`, `action: "disable"`, or `action: "status"` to control the models.

### Use a saved Chrome profile

1. Call `browser_profiles` with `action: "list"` to see the profiles.
2. Call `browser_profiles` with `action: "create"` and a name to add a profile.
3. Call `browser_profiles` with `action: "use"` to select the default profile for new tabs. Existing tabs keep their profiles.
4. Call `browser_open` to start Chrome with the selected profile. Use `profile` to select a profile for one tab.
5. Call `browser_profiles` with `action: "import"` to copy an existing user-data directory.

### Multi-profile tabs

One Chrome profile has one cookie jar. All tabs in one profile share the same cookies and sessions. For example, six tabs in one profile are six pages for the same Django user.

To work as different users at the same time, use different profiles:

1. Create the profiles. For example, call `browser_profiles` with `action: "create"` for `user1` through `user6`.
2. Open one tab for each profile:

```text
browser_open { url: "https://example.com/", profile: "user1", newTab: true }
browser_open { url: "https://example.com/", profile: "user2", newTab: true }
```

3. Use the tab IDs for the browser tools. Each tab keeps the cookies of its own profile.

A batch job can use different profiles in parallel. Set `profile` on each task, or set one default profile at the job level:

```json
{
  "action": "create",
  "concurrency": 6,
  "tasks": [
    { "url": "https://example.com/", "profile": "user1" },
    { "url": "https://example.com/", "profile": "user2" },
    { "url": "https://example.com/", "profile": "user3" }
  ]
}
```

The batch runner supports up to 6 parallel tabs. Six tasks with six different profiles can run at the same time. A task keeps its profile after stop and resume. If a task has no profile, it uses the job profile, or the current default profile at job creation. The tab list and the batch task results include the profile.

Each named profile runs as a separate Chrome process with its own persistent user-data directory. A profile can have multiple tabs, and all those tabs share the sessions of that profile.

### Connect to a running Chrome

1. Start Chrome with remote debugging. For example: `google-chrome --remote-debugging-port=9222`.
2. Call `browser_attach` with `action: "attach"` and the CDP URL.
3. Use the browser tools on the attached Chrome.

## REST API

The browser service uses these endpoints:

- `http://127.0.0.1:9333/healthz`
- `http://127.0.0.1:9333/v1/jobs`
- `http://127.0.0.1:9333/v1/...`
- `http://127.0.0.1:9333/mcp`

The service listens on localhost by default. Each response is JSON unless the request asks for a file or inline content. Each error has the form `{"error":"..."}`.

### Control endpoints

| Method | Path | Body or parameters |
|---|---|---|
| GET | `/healthz` | Service status, version, CDP port, and live URL. |
| GET | `/v1/health` | Chrome state, tab count, and file paths. |
| POST | `/v1/open` | `{url?, newTab?, profile?}`. |
| POST | `/v1/navigate` | `{url, tabId?, waitUntil?}`. |
| GET | `/v1/tabs` | List tabs. Each tab includes `profile`. |
| POST | `/v1/select` | `{tabId}`. |
| POST | `/v1/close` | `{tabId?}`. A request from the live panel is recorded as `user`; other callers are recorded as `agent`. |
| GET | `/v1/closed` | `limit?`, `since?`, `by?`. Return recent tab closures; use `by=user` for manual closures. |
| POST | `/v1/shutdown` | Close Chrome. The browser service stays running. |
| POST | `/v1/panel/close` | Close the AI Browser tab and Chrome after a delay. |

### Page endpoints

| Method | Path | Parameters |
|---|---|---|
| POST | `/v1/scrape` | `url?`, `tabId?`, `scrollToLoad?`, include flags, `save?`, `directory?`, `inline?`. |
| POST | `/v1/crawl` | `url?`, `urls?`, `maxPages?`, `maxDepth?`, `sameDomain?`, include and exclude patterns, `delayMs?`. |
| GET | `/v1/source` | `format=html|dom|text`, `selector?`, `maxChars?`, `save=1`, `inline=1`. |
| GET | `/v1/snapshot` | `maxElements?`, `includeText?`, `textLimit?`. |
| GET or POST | `/v1/parse` | Include flags and limits. |
| GET or POST | `/v1/images` | `maxImages?`, `download?`, `maxDownloads?`, `minWidth?`, `minHeight?`, `includeBackground?`. |
| POST | `/v1/download-image` | `url?`, `index?`, `selector?`, `name?`, `tabId?`. |
| GET or POST | `/v1/ocr` | `tabId?`, `selector?`, `fullPage?`, `imagePath?`, `lang?`, `psm?`. |
| GET or POST | `/v1/vision` | `tabId?`, `selector?`, `imagePath?`, `threshold?`, `topk?`, `includeOcr?`, `action?`. |
| GET or POST | `/v1/attach` | `action`, `cdpUrl?`, `host?`, `port?`. |
| GET or POST | `/v1/profiles` | `action`, `name?`, `sourceDir?`. |
| GET or POST | `/v1/sessions` | `action`, `name?`, `replace?`. |
| GET | `/v1/state` | `tabId?`. Return URL, ready state, and scroll state. |
| POST | `/v1/screenshot` | `fullPage?`, `selector?`, `inline?`, `format?`, `quality?`. |
| GET | `/v1/network` | `limit?`, `filter?`, `includeStatic?`, `includeBodies?`. |
| GET | `/v1/console` | `limit?`. |
| GET | `/v1/cookies` | `tabId?`, `urls?`. |
| POST | `/v1/cookies` | `{cookies:[...], tabId?, profile?}`. |

### Action endpoints

| Method | Path | Body |
|---|---|---|
| POST | `/v1/click` | `ref?`, `selector?`, `text?`, `x?`, `y?`, `button?`, `clickCount?`, `tabId?`. |
| POST | `/v1/type` | `text`, `ref?`, `selector?`, `submit?`, `clear?`, `delayMs?`, `tabId?`. |
| POST | `/v1/press` | `key`, `tabId?`. |
| POST | `/v1/scroll` | `dy?`, `dx?`, `smooth?`, `tabId?`. |
| POST | `/v1/wait` | `selector?`, `text?`, `urlContains?`, `networkIdle?`, `timeoutMs?`. |
| POST | `/v1/eval` | `script`, `tabId?`. |
| POST | `/v1/search` | `query`, `engine?`, `maxResults?`, `screenshot?`, `captchaMode?`, `tabId?`. |
| GET | `/v1/captcha` | Captcha status. |
| POST | `/v1/captcha` | `action`, `tabId?`, `timeoutMs?`, `screenshot?`. |

### Examples

```bash
# Open a page.
curl -s -X POST http://127.0.0.1:9333/v1/open \
  -H 'content-type: application/json' -d '{"url":"https://example.com"}'

# Save the source HTML.
curl -s 'http://127.0.0.1:9333/v1/source?format=html&maxChars=0'

# List interactive elements.
curl -s 'http://127.0.0.1:9333/v1/snapshot?maxElements=20'

# Click an element by reference.
curl -s -X POST http://127.0.0.1:9333/v1/click \
  -H 'content-type: application/json' -d '{"ref":"e3"}'

# Search with Google.
curl -s -X POST http://127.0.0.1:9333/v1/search \
  -H 'content-type: application/json' \
  -d '{"query":"DeepSeek Harness","engine":"google","maxResults":10}'
```

## MCP

The MCP server uses the same 31 tools and three resources:

- `browser://current/source`
- `browser://current/text`
- `browser://tabs`

Use one integration for each agent. Do not enable the native plugin and the MCP client with the same tool names at the same time.

### stdio

```yaml
- insert:
    - id: aibrowser-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: stdio
        command: node
        args: ["/absolute/path/bin/mcp-stdio.js"]
        failOnStartupError: true
```

### Streamable HTTP

```yaml
- insert:
    - id: aibrowser-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: streamable-http
        url: http://127.0.0.1:9333/mcp
```

Test the MCP server without DSH:

```bash
node test/mcp-client.mjs
```

## Configuration

The plugin bundle sets the service endpoint and the Chrome mode. To change them, add an override with the same entry ID to the DSH profile patch.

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

The override replaces the complete `config` object. Include all required fields in the override.

| Field | Default | Function |
|---|---|---|
| `endpoint` | `http://127.0.0.1:9333` | REST and MCP HTTP address. |
| `autoStart` | `true` | Start the local browser service when the plugin loads. |
| `headless` | `true` | Hide the Chrome window. |
| `chromePath` | Auto-detected | Path to the Chrome or Chromium executable. |
| `profileDir` | `.browserd/chrome-profile` | Chrome user-data directory. |
| `dataDir` | `.browserd` | Logs, cache, and local service data. |
| `token` | empty | Bearer token for the REST API. |
| `timeoutMs` | `180000` | Tool call timeout. |

LLM fallback settings come from the environment: `BROWSERD_LLM_BASE_URL`, `BROWSERD_LLM_API_KEY`, `BROWSERD_LLM_MODEL`, `BROWSERD_LLM_TIMEOUT_MS`, `BROWSERD_LLM_MAX_TOKENS`, `BROWSERD_LLM_MAX_INPUT_CHARS`. Job state is saved under `BROWSERD_JOBS_DIR` (default `<data-dir>/jobs`).

## Local service

Start the service directly:

```bash
node bin/browserd.js --port 9333 --warm
```

Useful options:

| Option | Default | Function |
|---|---|---|
| `--port <n>` | `9333` | REST and MCP HTTP port. |
| `--cdp-port <n>` | Port + 1 | Chrome DevTools port. |
| `--host <addr>` | `127.0.0.1` | Listen address. |
| `--data-dir <path>` | `.browserd` | Logs, PID, and service data. |
| `--profile <path>` | `.browserd/chrome-profile` | Chrome user-data directory. |
| `--chrome <path>` | Auto-detected | Chrome executable. |
| `--headless` | Off for a direct start | Run Chrome without a window. |
| `--no-sandbox` | Automatic | Disable the Chrome sandbox. |
| `--warm` | Off | Start Chrome at service start. |

Environment variables use the `BROWSERD_` prefix. Important variables:

`BROWSERD_PORT`, `BROWSERD_CDP_PORT`, `BROWSERD_HOST`, `BROWSERD_DATA_DIR`,
`BROWSERD_PROFILE_DIR`, `BROWSERD_PAGES_DIR`, `BROWSERD_SCREENSHOTS_DIR`,
`BROWSERD_DOWNLOADS_DIR`, `BROWSERD_IMAGES_DIR`, `BROWSERD_SCRAPES_DIR`,
`BROWSERD_MAX_IMAGE_BYTES`, `BROWSERD_TOKEN`,
`BROWSERD_CAPTURE_NETWORK_BODIES`, `BROWSERD_MAX_NETWORK_BODY_BYTES`,
`BROWSERD_MAX_NETWORK_BODY_CHARS`, `BROWSERD_OCR_LANG`, `BROWSERD_MODELS_DIR`,
`BROWSERD_VISION_IDLE_MS`, `BROWSERD_CDP_HOST`, `BROWSERD_HEADLESS`,
`BROWSERD_SANDBOX`, `BROWSERD_TIMEOUT_MS`, `BROWSERD_NAV_TIMEOUT_MS`,
`CHROME_PATH`, and `DISPLAY`.

The service writes these files:

- `pages/` — source files and metadata.
- `screenshots/` — screenshot files.
- `downloads/` — downloaded files.
- `images/` — downloaded images.
- `scrapes/` — page packages.
- `.browserd/browserd.log` — service log.
- `.browserd/chrome.log` — Chrome log.

## Local vision models

The repository contains these models:

| Path | Model | Source | License |
|---|---|---|---|
| `models/Xenova/yolos-tiny/` | YOLOS-tiny, COCO object detection, quantized ONNX | https://huggingface.co/Xenova/yolos-tiny | Apache-2.0 |
| `models/places365/places_fp16.onnx` | Places365-ResNet18, scene classification, fp16 ONNX | https://huggingface.co/mlboydaisuke/Places365-ResNet18-OpenVINO | MIT |
| `models/places365/categories_places365.txt` | Places365 class names | https://github.com/CSAILVision/places365 | Places365 attribution |

The YOLOS file is about 9.7 MB. The Places365 file is about 45.5 MB. Inference runs locally with `@xenova/transformers` and `onnxruntime-web` (WASM). No image is sent to a cloud provider.

`browser_vision` combines object boxes, scene labels, and Tesseract OCR. The OCR language data is in the `@tesseract.js-data/eng`, `@tesseract.js-data/rus`, and `@tesseract.js-data/hye` packages.

The vision models load on the first vision request. They unload after 60 seconds with no request. Set `BROWSERD_VISION_IDLE_MS` to change this delay. Use the `action` field of `browser_vision` to enable, disable, or check the models.

## Data and security

- The browser service listens on `127.0.0.1` by default.
- The OpenAI-style API is not used. The plugin has no account coupling.
- The plugin does not use a domain allow list. It does not use an approval policy for URLs.
- Chrome profiles contain cookies and sessions. Protect the `.browserd` directory and the profile directory.
- The service does not bypass CAPTCHA images or slider challenges. It detects them and reports them. A human must complete them in the visible panel.
- A self-signed certificate can cause a Chrome privacy warning. Complete the warning in the visible panel and continue.
- The service writes page and image data to local files. Remove these files when the investigation ends.
- The service stores REST and MCP logs in its data directory.

## Limits

- Image and slider CAPTCHA challenges need a human.
- Local vision models can make classification errors. Check the confidence values.
- The plugin needs an installed Chrome or Chromium.
- Linux is the tested platform. The code contains macOS and Windows Chrome paths, but the full test suite is not verified on those systems.
- Screenshot and network collection can be large. Set limits for large sites.

## Development

From a source checkout:

```bash
npm ci
node bin/browserd.js --port 9333 --warm
```

Run the main checks:

```bash
node test/e2e.mjs
node test/scrape.mjs
node test/vision.mjs
node test/mcp-client.mjs
```

Useful files:

- `bin/browserd.js` — start the browser service.
- `bin/mcp-stdio.js` — run the MCP server over stdio.
- `src/` — Chrome control, tabs, input, parsing, OCR, vision, API, and config.
- `plugin/index.js` — Host plugin and browser tools.
- `plugin/client.js` — DSH client tab and browser panel.
- `plugin/cordis.patch.yml` — DSH bundle patch.
- `models/` — local vision models.
- `test/` — browser, scrape, vision, MCP, input, and captcha checks.

## Files

| Path | Function |
|---|---|
| `bin/browserd.js` | Start the browser service. |
| `bin/mcp-stdio.js` | Start the MCP server over stdio. |
| `src/` | Browser control, page processing, OCR, vision, API, and configuration. |
| `plugin/` | Host plugin, client plugin, bundle patch, locale, and icon. |
| `models/` | Local vision models and labels. |
| `test/` | Test scripts. |
| `assets/` | Sample images for the vision demo. |
| `README.md` | This document. |
| `INSTALL.md` | Installation and troubleshooting guide. |
