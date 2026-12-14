window.__ModuleLoader__.load({
  id: "@aibrowser/dsh-browser",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");

    const ID = "@aibrowser/dsh-browser";
    const KIND = "browser";
    const DEFAULT_LIVE = "http://127.0.0.1:9333/live";
    const closedSessions = new Set();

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
    function AiBrowserBody({ useTabInfo, sessionId }) {
      const info = useTabInfo ? useTabInfo() : null;
      const tab = info?.tab;
      const value = tab?.navigation?.params?.url;
      React.useEffect(() => {
        const onMessage = (event) => {
          let expected = "";
          try {
            expected = new URL(liveBase()).origin;
          } catch {
            return;
          }
          if (event.origin !== expected) return;
          if (!event.data || event.data.type !== "aibrowser:close") return;
          if (sessionId) closedSessions.add(sessionId);
          try {
            tab?.actions?.close?.();
          } catch {
            /* tab is already gone */
          }
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
      }, [sessionId, tab?.actions]);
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

    const inject = ["slots", "sidebarRight", "sidebarRightTabs", "sessions"];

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
              {
                name: "sidebar.right.pane.tab",
                key: ID,
                inject: (sessionId) => ({ sessionId }),
              },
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

      // Open one AI Browser page in the right Sidebar when a Session is on
      // screen. The Sidebar is expanded if necessary; this never opens a
      // separate window. Chrome itself runs headless behind the panel.
      ctx.effect(() => {
        const done = new Set();
        let disposed = false;
        let pendingUntil = 0;
        const sessionId = () => {
          // The main chat view is the chat the user is writing in. The sidebar's
          // mounted Session can still be an older chat during a switch, which
          // previously caused the AI Browser tab to appear in the wrong chat.
          try {
            const list = ctx.sessions.list.getSnapshot();
            const current = list.ids.find(
              (id) => (list.byId[id]?.retainedBy?.mainView ?? 0) > 0,
            );
            if (current) return current;
          } catch {
            /* fall through to the sidebar's Session */
          }
          return ctx.sidebarRight.mounted.getSnapshot();
        };
        const ensure = () => {
          if (disposed || Date.now() < pendingUntil) return;
          const id = sessionId();
          if (!id || done.has(id) || closedSessions.has(id)) return;
          try {
            if (ctx.sidebarRight.tabsIn(id).some((tab) => tab.kind === KIND)) {
              done.add(id);
              return;
            }
            if (!ctx.sidebarRight.isExpanded()) {
              ctx.sidebarRight.toggleExpanded();
              pendingUntil = Date.now() + 500;
              return;
            }
            ctx.sidebarRight.openTabIn(id, KIND, { params: { url: liveBase() } });
            pendingUntil = Date.now() + 700;
          } catch {
            /* sidebar not adopted yet; retry */
          }
        };
        const timer = setInterval(ensure, 1000);
        const unsubscribe = ctx.sidebarRight.mounted.subscribe(ensure);
        ensure();
        return () => {
          disposed = true;
          clearInterval(timer);
          unsubscribe();
        };
      }, "aibrowser: auto open in sidebar");

    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
