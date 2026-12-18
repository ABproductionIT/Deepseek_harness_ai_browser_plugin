# Google Chrome Instruments — DSH plugin notes

This package adds the Host tools and the client tab for DeepSeek Harness.

This document is written in Simplified Technical English (ASD-STE100 style).

## Display data

- Title: **Google Chrome Instruments**
- Icon: Google Chrome icon
- Package name: `@aibrowser/dsh-browser`
- Client tab: AI Browser

The Plugins page reads the title and description from `locale/en.json`. It reads the icon from the package manifest. The icon is the Google Chrome icon.

## Install

Use the DSH Plugin Manager:

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

Approve the build scripts `sharp`, `tesseract.js`, and `protobufjs` when DSH asks. Then restart DSH.

The repository root is the installable bundle. The `plugin/` directory contains the Host entry, the client entry, the patch file, the locale file, and the icon. Do not install only the `plugin/` directory.

## Host tools

The Host entry registers 31 tools with the `browser_*` prefix. The tools connect to the local browser service at `http://127.0.0.1:9333` by default.

The Host entry starts the service when it is necessary. The service starts Chrome when a tool or the panel needs a page.

Use `browser_shutdown` to close the AI Browser tab and all Chrome profiles. Use `browser_close` to close one Chrome tab and keep the panel open.

## Client tab

The client plugin registers a tab with kind `browser`. The tab shows the local live view from the browser service. The plugin disables the built-in iframe browser.

- The tab opens in the right sidebar when the agent uses a browser tool in the current chat.
- A click on a chat does not open the tab.
- A request is bound to the current chat session ID.
- The panel shows up to 6 Chrome tabs as a grid in the top half.
- Each tab header shows its Chrome profile name when the tab uses a named profile. Tabs in one profile share cookies; tabs in different profiles use different sessions.
- `browser_open` accepts `profile`. `browser_batch` accepts `profile` on the job or on a task. Multiple profiles can run at the same time (up to 6 parallel batch tabs).
- The panel shows the last 500 console log lines and agent log lines in the bottom half. Each line has the number of its tab in the grid.
- `browser_log` writes a line from the agent for a tab, with a level and optional structured data.
- The address bar is visible in the top bar. Press Enter to load the URL in the selected tab.
- The panel has Take control and Release control controls. It has no other top-bar buttons.
- During manual control, each tab header has a close button. The user can close a tab directly.
- `browser_tabs` reports recent closures with `closedBy`. Manual closures have `closedBy: "user"`; agent closures have `closedBy: "agent"`.
- The panel forwards clicks, wheel events, keys, and pointer movement to Chrome.

The live view uses `http://127.0.0.1:9333/live` by default. To use another service, set `aibrowser.liveUrl` in the DSH console.

## Bundle patch

`cordis.patch.yml` has these tasks:

- Add the `aibrowser-chrome` entry.
- Disable the built-in `ui-sidebar-browser` entry.

The default config uses a local endpoint, automatic service start, and a hidden Chrome window.

## Documentation

- [Root README](../README.md) — features, tools, API, MCP, and security.
- [Installation guide](../INSTALL.md) — installation, configuration, and troubleshooting.
