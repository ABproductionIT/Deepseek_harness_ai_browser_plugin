window.__ModuleLoader__.load({
  id: "@aibrowser/dsh-browser",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");

    const ID = "@aibrowser/dsh-browser";
    const KIND = "browser";
    const DEFAULT_LIVE = "http://127.0.0.1:9333/live";

    function liveBase() {
      try {
        return localStorage.getItem("aibrowser.liveUrl") || DEFAULT_LIVE;
      } catch {
        return DEFAULT_LIVE;
      }
    }

    function isLiveUrl(value) {
      return /^https?:\/\/127\.0\.0\.1:\d+\/live(?:\?|$)/.test(String(value || ""));
    }

    function panelUrl(value) {
      const base = liveBase();
      if (!value) return base;
      if (isLiveUrl(value)) return value;
      if (/^https?:\/\//i.test(String(value))) return `${base}?url=${encodeURIComponent(value)}`;
      return base;
    }

    /**
     * The DSH Sidebar body. It is not the DSH iframe browser: the frame only
     * loads our localhost /live page, which mirrors and controls the real
     * Chrome. External URLs are navigated inside Chrome by /live?url=...
     */
    function AiBrowserBody({ useTabInfo }) {
      const info = useTabInfo ? useTabInfo() : null;
      const value = info?.tab?.navigation?.params?.url;
      return React.createElement("iframe", {
        title: "AI Browser",
        src: panelUrl(value),
        style: {
          display: "block",
          width: "100%",
          height: "100%",
          minHeight: "220px",
          border: 0,
          background: "#0e1116",
        },
        allow: "clipboard-read; clipboard-write; fullscreen",
        referrerPolicy: "no-referrer",
      });
    }

    function AiBrowserTitle() {
      return React.createElement(
        "span",
        { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
        React.createElement("span", { "aria-hidden": "true" }, "AI"),
        React.createElement("span", null, "Browser"),
      );
    }

    const inject = ["slots", "sidebarRightTabs"];

    function apply(ctx) {
      const definition = {
        id: ID,
        kind: KIND,
        multiple: true,
        priority: "extension",
        title: () => "AI Browser",
        guide: [
          {
            id: "open",
            order: 30,
            title: () => "AI Browser",
            description: () => "Real Chrome inside the right Sidebar",
          },
        ],
      };

      ctx.effect(
        () => ctx.sidebarRightTabs.register(definition),
        "aibrowser: tab type",
      );
      ctx.effect(
        () =>
          ctx.slots.inject("sidebar.right.pane.tab", () =>
            ctx.slots.register(
              { name: "sidebar.right.pane.tab", key: ID },
              AiBrowserBody,
            ),
          ),
        "aibrowser: tab body",
      );
      ctx.effect(
        () =>
          ctx.slots.inject("sidebar.right.pane.tab.title", () =>
            ctx.slots.register(
              { name: "sidebar.right.pane.tab.title", key: ID },
              AiBrowserTitle,
            ),
          ),
        "aibrowser: tab title",
      );

    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
