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
      if (/^https?:\/\//i.test(String(value))) {
        try {
          const url = new URL(base);
          url.searchParams.set("url", value);
          return url.toString();
        } catch {
          return `${base}?url=${encodeURIComponent(value)}`;
        }
      }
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

      // The AI Browser tab is NOT opened by clicking chats. The Host sends the
      // session id only when a browser tool is actually used; this window polls
      // for a request addressed to its current main-view Session. Clicking any
      // other chat therefore leaves the Sidebar alone.
      ctx.effect(() => {
        let disposed = false;
        let pending = null;
        let pendingUntil = 0;
        const sessionId = () => {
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
        const openPending = () => {
          if (!pending) return;
          const id = pending;
          const current = sessionId();
          if (current && current !== id) {
            pending = null;
            return;
          }
          if (Date.now() > pendingUntil) {
            pending = null;
            return;
          }
          try {
            if (ctx.sidebarRight.tabsIn(id).some((tab) => tab.kind === KIND)) {
              pending = null;
              return;
            }
            if (!ctx.sidebarRight.isExpanded()) {
              ctx.sidebarRight.toggleExpanded();
              return;
            }
            ctx.sidebarRight.openTabIn(id, KIND, { params: { url: liveBase() } });
            pending = null;
          } catch {
            /* sidebar not adopted yet; retry on the next tick */
          }
        };
        let liveOrigin = "";
        try {
          liveOrigin = new URL(liveBase()).origin;
        } catch {
          liveOrigin = "";
        }
        const tick = async () => {
          if (disposed) return;
          openPending();
          if (pending || !liveOrigin) return;
          const id = sessionId();
          if (!id) return;
          try {
            const res = await fetch(
              `${liveOrigin}/v1/panel/open?sessionId=${encodeURIComponent(id)}`,
              { cache: "no-store", signal: AbortSignal.timeout?.(1500) },
            );
            if (!res.ok) return;
            const value = await res.json();
            if (!value?.open) return;
            pending = id;
            pendingUntil = Date.now() + 5000;
            closedSessions.delete(id);
            openPending();
          } catch {
            /* browserd is not running yet; the next tick retries */
          }
        };
        const timer = setInterval(tick, 1000);
        return () => {
          disposed = true;
          clearInterval(timer);
        };
      }, "aibrowser: open on browser activity");
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
