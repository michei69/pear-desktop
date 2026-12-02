// The YTM window: its options and saved bounds, the user agent per destination,
// the title, and the page it starts on. Also the channel to its page runtime.

import { app, type BrowserWindowConstructorOptions, BrowserWindow, dialog, net, screen, shell } from "electron";
import { STARTING_PAGES, type StartingPage } from "@pear/sdk/core-config";
import { CHANNEL, type HostEvent } from "@pear/sdk/protocol";
import { fixedChromeUserAgent, isGoogleAuth, isYtmUrl, YTM_ORIGIN } from "../shared/user-agent.ts";
import { APP_NAME, relaunchOptions } from "./app-identity.ts";
import type { Settings, WindowState } from "./config.ts";
import { errorPage, loadFailureAction } from "./load-failure.ts";
import { navigationAction, restrictedRegionRedirect, windowOpenAction } from "./links.ts";
import { PLAYER_PAGE_CSS } from "./player-page.ts";
import type { PluginHost } from "./plugins.ts";
import { openSettingsWindow, settingsWindowContents } from "./settings-window.ts";
import { alive, appIcon, focusWindow, secureWebPreferences, showWhenReady } from "./windows.ts";
import { DEFAULT_WINDOW_SIZE, MIN_HEIGHT, MIN_WIDTH } from "./window-size.ts";

/** macOS: YTM's own nav bar becomes the drag region, with room for the traffic lights. */
const MAC_TITLE_BAR_CSS = `
ytmusic-nav-bar { position: relative; }
ytmusic-nav-bar::before { content: ""; position: absolute; inset: 0; -webkit-user-select: none; app-region: drag; }
ytmusic-nav-bar > .left-content > *, ytmusic-nav-bar > .center-content > *, ytmusic-nav-bar > .right-content > *,
iron-icon, ytmusic-pivot-bar-item-renderer, .tab-title, a, tp-yt-iron-dropdown, tp-yt-paper-dialog { app-region: no-drag; }
ytmusic-app-layout#layout { --ytmusic-nav-bar-offset: 24px; --ytmusic-nav-bar-height: calc(64px + var(--ytmusic-nav-bar-offset)); }
ytmusic-app-layout#layout ytmusic-nav-bar { padding-top: var(--ytmusic-nav-bar-offset); }
`;

/** 'ready-to-show' waits for the remote page's first paint, which takes seconds on a cold start. */
const EARLY_SHOW_DELAY_MS = 500;
/** YTM's own background, so the window doesn't flash white while loading. */
const BACKGROUND_COLOR = "#030303";
/** A minute hidden before Blink's re-fetchable resource caches are dropped. */
const HIDDEN_CACHE_RELEASE_MS = 60_000;

/** The standalone settings window only follows state, not page-runtime traffic. */
const SETTINGS_EVENTS = new Set<HostEvent["type"]>([
  "plugin-state",
  "plugin-states",
  "plugin-error",
  "plugin-status",
  "core-state",
  "themes",
]);

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export class MainWindow {
  #settings: Settings;
  #plugins: PluginHost;
  #window: BrowserWindow | undefined;
  /** Whether the page runtime of the current page is up (it can show the in-page settings). */
  #runtimeUp = false;
  /** Whether create() has run: a macOS activate before that must not race the first window. */
  #started = false;
  #electronUserAgent = "";
  #pendingStartingPage: string | undefined;
  #ytmUserAgent = "";

  constructor(settings: Settings, plugins: PluginHost) {
    this.#settings = settings;
    this.#plugins = plugins;
  }

  /** The window, unless there is none (yet, or any more). */
  get window() {
    return alive(this.#window);
  }

  /** True once the first window has been created (or is being created). */
  get started() {
    return this.#started;
  }

  /**
   * Once the app is ready: YTM gets Chromium's own user agent unless
   * advanced.overrideUserAgent is on, which sends the fixed Chrome one; Google
   * sign-in always gets Electron's (returned).
   */
  useYtmUserAgent(override: boolean) {
    this.#electronUserAgent = app.userAgentFallback;
    this.#ytmUserAgent = override ? fixedChromeUserAgent(process.platform) : this.#electronUserAgent;
    app.userAgentFallback = this.#ytmUserAgent;
    return this.#electronUserAgent;
  }

  /** Sends an event to the page runtime (and to the standalone settings window, if it follows that). */
  readonly send = (event: HostEvent) => {
    this.window?.webContents.send(CHANNEL.event, event);
    if (SETTINGS_EVENTS.has(event.type)) settingsWindowContents()?.send(CHANNEL.event, event);
  };

  /** The in-page overlay when YTM is up, otherwise the standalone window; always the window when asked. */
  readonly openSettings = () => {
    const window = this.window;
    if (this.#settings.core("settingsUi").separateWindow || !window || !this.#runtimeUp) {
      openSettingsWindow(this.#settings.core("appearance").useYtmIcons);
      return;
    }
    focusWindow(window);
    this.send({ type: "ui", action: "open-settings" });
  };

  /** On screen: shown and not minimized. */
  get visible() {
    const window = this.window;
    return !!window && window.isVisible() && !window.isMinimized();
  }

  focus() {
    const window = this.window;
    if (window) focusWindow(window);
  }

  /** A page runtime said hello; it can show the in-page settings if it is this window's. */
  runtimeBootstrapped(sender: Electron.WebContents) {
    if (!this.#window || sender !== this.#window.webContents) return;
    this.#runtimeUp = true;
    // The last song loads, and the page then moves to the starting page.
    const browseId = this.#pendingStartingPage;
    this.#pendingStartingPage = undefined;
    if (browseId) {
      void sender
        .executeJavaScript(navigateInApp(browseId))
        .catch((error) => console.warn("[pear] couldn't open the starting page", error));
    }
  }

  create() {
    const settings = this.#settings;
    // Idempotent: callers (the macOS activate handler) may ask while the
    // window is up, or before the first one was built.
    const existing = this.window;
    if (existing) return existing;
    this.#started = true;
    const window = new BrowserWindow(this.#options());
    this.#window = window;
    if (settings.window?.maximized) window.maximize();
    // The window paints its own background colour, so show it once the page has
    // painted or after a short timer, whichever comes first.
    showWhenReady(
      window,
      EARLY_SHOW_DELAY_MS,
      () => !this.#startsHidden(),
      () => console.info(`[pear] startup: window shown after ${Math.round(performance.now())}ms`),
    );

    // The custom title stays put; without one the window follows the page's.
    window.on("page-title-updated", (event) => {
      if (!settings.core("window").customWindowTitle) return;
      event.preventDefault();
      window.setTitle(windowTitle(settings, window));
    });

    // YTM asks "leave page?" while playing, which would silently cancel quitting.
    window.webContents.on("will-prevent-unload", (event) => event.preventDefault());
    window.webContents.on("render-process-gone", (_event, details) => {
      this.#runtimeUp = false;
      // A clean exit (a quit, or a reload) is not a crash.
      if (details.reason !== "clean-exit") void this.#crashed(window, details);
    });
    this.#followNavigation(window);
    routeLinks(window);
    this.#saveBounds(window);
    this.#reportVisibility(window);
    this.#handleLoadFailures(window);
    window.webContents.on("dom-ready", () => {
      // Player-page rules go into every window; the macOS title-bar fix is
      // skipped while the in-app menu draws its own.
      void window.webContents.insertCSS(PLAYER_PAGE_CSS);
      if (process.platform === "darwin" && !settings.plugin("in-app-menu")?.enabled) {
        void window.webContents.insertCSS(MAC_TITLE_BAR_CSS);
      }
    });
    const general = settings.core("general");
    const start = net.isOnline() ? startUrl(general, settings.lastPlayback) : `${YTM_ORIGIN}/`;
    this.#pendingStartingPage =
      isYtmUrl(start) && new URL(start).pathname === "/watch" ? startingBrowseId(general.startingPage) : undefined;
    load(window, start);
    return window;
  }

  #options(): BrowserWindowConstructorOptions {
    const settings = this.#settings;
    const pluginOptions = this.#plugins.windowOptions();
    // Plugins may override these (frame, transparency, colors)…
    const defaults: BrowserWindowConstructorOptions = {
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      backgroundColor: BACKGROUND_COLOR,
      alwaysOnTop: settings.core("window").alwaysOnTop,
      title: settings.core("window").customWindowTitle || APP_NAME,
      icon: appIcon(settings.core("appearance").useYtmIcons),
      autoHideMenuBar: settings.core("window").hideMenu,
      ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
    };
    // …but not geometry, visibility or the security-relevant preferences.
    const enforced: BrowserWindowConstructorOptions = {
      ...windowBounds(settings.window),
      show: false,
      webPreferences: {
        ...pluginOptions.webPreferences,
        ...secureWebPreferences(),
        // performance.backgroundThrottle opts into Chromium's throttling while hidden.
        backgroundThrottling: settings.core("performance").backgroundThrottle === true,
      },
    };
    return { ...defaults, ...pluginOptions, ...enforced };
  }

  /** Hidden starts only make sense with a tray icon to bring the window back. */
  #startsHidden() {
    const tray = this.#settings.plugin("tray");
    return !(tray?.config.showAtStartup ?? this.#settings.core("window").appVisible) && Boolean(tray?.enabled);
  }

  #followNavigation(window: BrowserWindow) {
    // Keep navigator.userAgent consistent with the UA header per destination.
    window.webContents.on("did-start-navigation", ({ url, isMainFrame, isSameDocument }) => {
      if (!isMainFrame) return;
      if (!isSameDocument) this.#runtimeUp = false;
      const userAgent = isGoogleAuth(url) ? this.#electronUserAgent : this.#ytmUserAgent;
      if (window.webContents.getUserAgent() !== userAgent) window.webContents.setUserAgent(userAgent);
    });
  }

  /** The page keeps rendering while the window is off screen (no background throttling); tell it, so visual plugins can pause. */
  #reportVisibility(window: BrowserWindow) {
    let reported = this.visible;
    let hiddenCacheTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelHiddenCacheRelease = () => {
      clearTimeout(hiddenCacheTimer);
      hiddenCacheTimer = undefined;
    };
    const releaseCaches = () => {
      if (window.isDestroyed()) return;
      void window.webContents.executeJavaScript("window.pearPerf?.clearCache()").catch(() => {
        // The page may be mid-navigation; the next hide tries again.
      });
    };
    /** Hidden to tray: decoded images and fonts are re-fetchable, so hand the caches back after a while. */
    const scheduleHiddenCacheRelease = () => {
      cancelHiddenCacheRelease();
      hiddenCacheTimer = setTimeout(() => {
        hiddenCacheTimer = undefined;
        if (this.visible || window.isDestroyed()) return;
        releaseCaches();
      }, HIDDEN_CACHE_RELEASE_MS);
    };
    const report = () => {
      const visible = this.visible;
      if (visible === reported) return;
      reported = visible;
      this.send({ type: "window-visibility", visible });
    };
    window.on("show", report);
    window.on("hide", report);
    window.on("minimize", report);
    window.on("restore", report);
    // Only a hidden-to-tray window (not a minimized one) gives its caches back;
    // showing it again before the minute is up cancels the release.
    window.on("hide", scheduleHiddenCacheRelease);
    window.on("show", cancelHiddenCacheRelease);
    window.on("closed", cancelHiddenCacheRelease);
    // performance.aggressiveMemoryRelease: also drop them shortly after minimizing.
    window.on("minimize", () => {
      if (this.#settings.core("performance").aggressiveMemoryRelease !== true) return;
      setTimeout(releaseCaches, 1_000).unref?.();
    });
  }

  /** A dead or killed renderer asks what to do, instead of leaving a blank window. */
  async #crashed(window: BrowserWindow, details: Electron.RenderProcessGoneDetails) {
    const t = this.#plugins.t;
    console.error(t("main.console.unresponsive.details", "Unresponsive Error!\n{{error}}", { error: JSON.stringify(details, null, "\t") }));
    const { response } = await dialog.showMessageBox(window, {
      type: "error",
      title: t("main.dialog.unresponsive.title", "Window Unresponsive"),
      message: t("main.dialog.unresponsive.message", "The Application is Unresponsive"),
      detail: t("main.dialog.unresponsive.detail", "We are sorry for the inconvenience! please choose what to do:"),
      buttons: [
        t("main.dialog.unresponsive.buttons.wait", "Wait"),
        t("main.dialog.unresponsive.buttons.relaunch", "Relaunch"),
        t("main.dialog.unresponsive.buttons.quit", "Quit"),
      ],
      cancelId: 0,
    });
    if (response === 1) {
      app.relaunch(relaunchOptions());
      app.quit();
    } else if (response === 2) {
      app.quit();
    }
  }

  /** Offline, the home page (which works offline); otherwise an error page with a Retry. */
  #handleLoadFailures(window: BrowserWindow) {
    window.webContents.on("did-fail-load", (_event, errorCode, description, url, isMainFrame) => {
      if (!isMainFrame) return;
      const action = loadFailureAction(errorCode, url);
      if (action === "ignore") return;
      if (action === "home") {
        load(window, `${YTM_ORIGIN}/`);
        return;
      }
      console.warn(`[pear] couldn't load ${url}: ${description} (${errorCode})`);
      const t = this.#plugins.t;
      const text = {
        title: APP_NAME,
        message: t("main.error-page.message", "Cannot load {{applicationName}}… Internet disconnected?"),
        retry: t("main.error-page.retry", "Retry"),
      };
      load(window, errorPage(url, text));
    });
  }

  #saveBounds(window: BrowserWindow) {
    const settings = this.#settings;
    /** A drag makes dozens of resize/move events; one write after it settles is enough. */
    const SAVE_DELAY_MS = 500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = "";
    const save = () => {
      if (!alive(window) || window.isMinimized()) return;
      const maximized = window.isMaximized();
      // Maximized, keep the size to restore to.
      const bounds = maximized ? (settings.window ?? window.getNormalBounds()) : window.getBounds();
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height},${maximized}`;
      if (key === last) return;
      last = key;
      settings.window = { ...bounds, maximized };
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(save, SAVE_DELAY_MS);
    };
    window.on("resize", schedule);
    window.on("move", schedule);
    window.on("maximize", schedule);
    window.on("unmaximize", schedule);
    // A quit right after a drag would otherwise lose the last change: persist it
    // while the window is still alive (saving needs getBounds()/isMaximized()).
    window.on("close", () => {
      clearTimeout(timer);
      timer = undefined;
      save();
      settings.flush();
    });
    window.on("closed", () => clearTimeout(timer));
  }
}

/** `loadURL` rejects on every failed navigation; `did-fail-load` reports it, so the rejection needs no handling. */
function load(window: BrowserWindow, url: string) {
  window.loadURL(url).catch(() => {});
}

/** YTM links stay in this window, other web pages open in the browser, the rest nowhere; popups follow the same rules. */
function routeLinks(window: BrowserWindow) {
  const { webContents } = window;
  webContents.setWindowOpenHandler(({ url }) => {
    const action = windowOpenAction(url);
    switch (action) {
      case "load":
        load(window, url);
        return { action: "deny" };
      case "popup":
        // Electron 45 no longer shares the opener's process with window.open()
        // children by default; in-app OAuth popups need `window.opener` to finish.
        return { action: "allow", overrideBrowserWindowOptions: { webPreferences: { sandbox: false } } };
      case "external":
        void shell.openExternal(url);
        return { action: "deny" };
      default:
        return { action: "deny" };
    }
  });
  // Page-initiated navigations and redirects (sign-in's way back), with the same rules.
  const route = (event: Electron.Event, url: string) => {
    const action = navigationAction(url);
    if (action === "allow") return;
    event.preventDefault();
    if (action === "external") void shell.openExternal(url);
  };
  webContents.on("will-navigate", (event) => route(event, event.url));
  // Regions where YTM is restricted: its redirect to /premium goes to sign-in instead.
  webContents.on("will-redirect", (event) => {
    const signin = restrictedRegionRedirect(event.url);
    if (!signin) {
      route(event, event.url);
      return;
    }
    event.preventDefault();
    webContents.loadURL(signin).catch(() => {});
  });
  // A popup could otherwise navigate its own window anywhere.
  webContents.on("did-create-window", (popup) => routeLinks(popup));
}

/** The custom window title, or the page's. */
export function windowTitle(settings: Settings, window: BrowserWindow) {
  return settings.core("window").customWindowTitle || window.webContents.getTitle() || APP_NAME;
}

function startingBrowseId(page: StartingPage) {
  if (!page) return undefined;
  return STARTING_PAGES[page]?.replace(/^\/browse\//, "");
}

/** Page script: YTM's own in-app navigation to a browse page, once its app is up. */
function navigateInApp(browseId: string) {
  return `(async () => {
    await customElements.whenDefined("ytmusic-app");
    for (let i = 0; i < 100; i++) {
      const app = document.querySelector("ytmusic-app");
      if (typeof app?.navigate === "function") return void app.navigate(${JSON.stringify(browseId)});
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })()`;
}

/** The last song if the startup toggle is on, otherwise the starting page. */
function startUrl(general: { resumeOnStart: boolean; startingPage: StartingPage }, lastPlayback: string | undefined) {
  const last = general.resumeOnStart && lastPlayback ? URL.parse(lastPlayback) : null;
  // Only a track resumes: the key can hold an older build's page URL.
  if (last && last.origin === YTM_ORIGIN && last.pathname === "/watch") return last.toString();
  return new URL(STARTING_PAGES[general.startingPage] ?? "/", `${YTM_ORIGIN}/`).toString();
}

function windowBounds(saved: WindowState | undefined): Partial<Rect> {
  if (!saved) return { ...DEFAULT_WINDOW_SIZE };
  const { x, y, width, height } = saved;
  const size = { width, height };
  if (x === undefined || y === undefined) return size;
  const bounds = { x, y, width, height };
  // Ignore positions on displays that are no longer connected.
  const visible = screen.getAllDisplays().some((display) => intersects(bounds, display.workArea));
  return visible ? bounds : size;
}

function intersects(a: Rect, b: Rect) {
  const overlapsX = a.x < b.x + b.width && a.x + a.width > b.x;
  const overlapsY = a.y < b.y + b.height && a.y + a.height > b.y;
  return overlapsX && overlapsY;
}
