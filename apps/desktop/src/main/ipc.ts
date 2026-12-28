import { app, BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, shell } from "electron";
import { pluginActions } from "@pear/sdk";
import { isCoreSection, type CoreSection } from "@pear/sdk/core-config";
import { isRecord } from "@pear/sdk/util";
import {
  type Bootstrap,
  CHANNEL,
  type CoreCommandName,
  type CoreCommands,
  type CoreState,
  type PluginInfo,
  type RestartRequirement,
} from "@pear/sdk/protocol";
import { isSettingsUrl, isYtmUrl } from "../shared/user-agent.ts";
import { getAppMeta } from "./app-meta.ts";
import { buildLabel, channel, commit, copyright } from "./app-info.ts";
import { flagMetadata } from "./flag-metadata.ts";
import { relaunchOptions } from "./app-identity.ts";
import type { PageRequests } from "./page-requests.ts";
import type { PlayerMirror } from "./player.ts";
import type { PluginHost } from "./plugins.ts";
import type { RestartSessions } from "./settings-window.ts";
import type { Themes } from "./themes.ts";

/** YTM (with the page runtime) and the standalone settings window. */
function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent) {
  const frame = event.senderFrame;
  // Only top-level frames: an iframe on YTM's origin is not the runtime.
  if (!frame || frame.parent) return false;
  return isYtmUrl(frame.url) || isSettingsUrl(frame.url);
}

/** The page runtime of a YTM window; trusted senders only. */
function isPageRuntime(event: IpcMainInvokeEvent | IpcMainEvent) {
  return isYtmUrl(event.senderFrame!.url);
}

/** Commands only the page runtime sends: it answers requests and reports the player. */
const PAGE_RUNTIME_COMMANDS = new Set<unknown>(["plugin:respond", "player:update"]);

function assertPatch(patch: unknown): asserts patch is Record<string, unknown> {
  if (!isRecord(patch)) throw new Error("[pear] config patch must be an object");
}

/** Schemes the page may hand to the system; `file:` and custom handlers stay out of reach. */
const EXTERNAL_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);

function openExternal(url: unknown) {
  const parsed = URL.parse(String(url));
  if (!parsed || !EXTERNAL_SCHEMES.has(parsed.protocol)) {
    throw new Error(`[pear] refusing to open ${String(url)}`);
  }
  return shell.openExternal(parsed.toString()).then(() => undefined);
}

type Handlers = { [K in CoreCommandName]: (...args: Parameters<CoreCommands[K]>) => unknown };

export interface IpcEnvironment {
  plugins: PluginHost;
  player: PlayerMirror;
  requests: PageRequests;
  settingsPath: string;
  /** The page runtime of the main window has bootstrapped (it can show the in-page settings). */
  onRuntimeBootstrap(sender: Electron.WebContents): void;
  /** Whether the main window is on screen. */
  windowVisible(): boolean;
  /** The main window, for dialogs a command opens. */
  window(): BrowserWindow | undefined;
  /** Opens (or focuses) the standalone settings window. */
  openSettingsWindow(): void;
  /** Batches restart requirements from the settings surfaces (the standalone window's too). */
  restarts: RestartSessions;
  /** The theme engine: its state and the commands that edit it. */
  themes: Themes;
  /** The open YTM page's language, kept in step with the app's. */
  language: {
    /** The page's UI language as an app language; null when it isn't one we ship. */
    fromYtm(): Promise<string | null>;
    /** Points the page at the active app language (it reloads the page). */
    toYtm(): Promise<void>;
  };
  /** Forwards page-side events (lyrics updates) to the API server, when it runs. */
  apiPageEvent?(name: string, payload: unknown): void;
  /** Runs the update check now (the About section's button, and the menu's entry). */
  checkUpdates?(): void;
  core: {
    states(): Record<CoreSection, CoreState>;
    /** False when the core refused the change (a declined beta→stable switch). */
    setConfig(section: CoreSection, patch: Record<string, unknown>): boolean | Promise<boolean>;
  };
  /** The "restart on config changes" option: what a settings change from the surfaces restarts. */
  restartOnConfigChanges(): boolean;
  restart(): void;
  /** The page runtime bundle served over IPC to top-level YTM frames. */
  pageRuntime?: string;
  /** Writes pending (debounced) settings; `app.exit()` skips `before-quit`, which would otherwise flush them. */
  flushSettings(): void;
}

export function setupIpc({
  plugins,
  player,
  requests,
  settingsPath,
  onRuntimeBootstrap,
  windowVisible,
  window,
  openSettingsWindow,
  restarts,
  themes,
  language,
  apiPageEvent,
  checkUpdates,
  core,
  restartOnConfigChanges,
  restart,
  pageRuntime,
  flushSettings,
}: IpcEnvironment) {
  /** The `destroyed` cleanup of each open restart session, removed when it closes normally. */
  const restartDestroyed = new Map<number, () => void>();
  const handlers: Handlers = {
    ping: (message) => `pong: ${message}`,
    "app:relaunch": () => {
      app.relaunch(relaunchOptions());
      // `app.exit()` skips `before-quit`, where the debounced settings write normally happens.
      flushSettings();
      app.exit(0);
    },
    "app:open-settings-window": () => openSettingsWindow(),
    "plugin:set-enabled": async (id, enabled) => {
      await plugins.setEnabled(String(id), Boolean(enabled));
      // Enabling or disabling restarts when the option is on; plain config edits do not.
      if (restartOnConfigChanges()) restart();
    },
    "plugin:set-config": async (id, patch) => {
      assertPatch(patch);
      await plugins.setConfig(String(id), patch);
    },
    "plugin:invoke": (id, command, args) => {
      if (!Array.isArray(args)) throw new Error("[pear] plugin invoke args must be an array");
      return plugins.invoke(String(id), String(command), args);
    },
    "plugin:respond": (requestId, ok, value) => requests.respond(Number(requestId), Boolean(ok), value),
    "core:set-config": async (section, patch) => {
      if (!isCoreSection(String(section))) throw new Error(`[pear] unknown settings section: ${String(section)}`);
      assertPatch(patch);
      // The outcome: false leaves the control on the real value when the core refuses the change.
      return core.setConfig(section, patch);
    },
    "theme:select": (id) => themes.select(String(id), window()),
    "theme:allow-script": (id) => themes.allowScript(String(id), window()),
    "theme:set-preset": (themeId, preset) => themes.setPreset(String(themeId), String(preset)),
    "theme:set-palette-value": (themeId, key, value) => themes.setPaletteValue(String(themeId), String(key), String(value)),
    "theme:reset-palette": (themeId) => themes.resetPalette(String(themeId)),
    // The picker is the only source of paths: a renderer-supplied path would let
    // the page read any file on disk into the (broadcast) theme CSS.
    "theme:import": () => themes.import(undefined, window()),
    "theme:open-folder": () => themes.openFolder(),
    "language:from-\u0079outube": () => language.fromYtm(),
    "language:to-\u0079outube": () => language.toYtm(),
    "api:page-event": (name, payload) => apiPageEvent?.(String(name), payload),
    "app:show-settings-file": () => shell.showItemInFolder(settingsPath),
    "app:edit-config": async () => {
      await shell.openPath(settingsPath);
    },
    "app:open-external": (url) => openExternal(url),
    "app:meta": () => getAppMeta(),
    "flags:metadata": () => flagMetadata(),
    "app:check-updates": () => checkUpdates?.(),
    "app:toggle-devtools": () => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (isYtmUrl(window.webContents.getURL())) window.webContents.toggleDevTools();
      }
    },
    "player:update": (state) => player.update(state),
  };

  ipcMain.handle(CHANNEL.invoke, (event, name: unknown, args: unknown) => {
    if (!isTrustedSender(event)) throw new Error("[pear] invoke from untrusted frame");
    if (PAGE_RUNTIME_COMMANDS.has(name) && !isPageRuntime(event)) {
      throw new Error(`[pear] ${String(name)} is for the page runtime`);
    }
    if (typeof name !== "string") throw new Error(`[pear] unknown command: ${String(name)}`);
    if (!Array.isArray(args)) throw new Error("[pear] invoke args must be an array");
    // The restart sessions are not in CoreCommands: only the settings surfaces send them.
    if (name === "settings:restart-open" || name === "settings:restart-add" || name === "settings:restart-close") {
      const requirements = Array.isArray(args[0]) ? (args[0] as RestartRequirement[]) : [];
      const session = event.sender.id;
      switch (name) {
        case "settings:restart-open": {
          const previousDestroyed = restartDestroyed.get(session);
          if (previousDestroyed) event.sender.off("destroyed", previousDestroyed);
          restarts.open(session);
          // A window can go away without closing its session (crash, app-quit path).
          const destroyed = () => {
            restartDestroyed.delete(session);
            restarts.close(session);
          };
          restartDestroyed.set(session, destroyed);
          event.sender.once("destroyed", destroyed);
          return;
        }
        case "settings:restart-add":
          return restarts.add(session, requirements);
        default: {
          const destroyed = restartDestroyed.get(session);
          if (destroyed) {
            event.sender.off("destroyed", destroyed);
            restartDestroyed.delete(session);
          }
          return restarts.close(session, requirements);
        }
      }
    }
    if (!Object.hasOwn(handlers, name)) {
      throw new Error(`[pear] unknown command: ${String(name)}`);
    }
    return (handlers[name as CoreCommandName] as (...a: unknown[]) => unknown)(...args);
  });

  ipcMain.on(CHANNEL.bootstrap, (event) => {
    if (!isTrustedSender(event)) {
      event.returnValue = null;
      return;
    }
    if (isPageRuntime(event)) onRuntimeBootstrap(event.sender);
    event.returnValue = { ...bootstrapPayload(plugins, themes, core), windowVisible: windowVisible() };
  });

  ipcMain.on(CHANNEL.pageRuntime, (event) => {
    if (!isTrustedSender(event) || !isPageRuntime(event)) {
      event.returnValue = null;
      return;
    }
    event.returnValue = pageRuntime ?? null;
  });
}

function bootstrapPayload(plugins: PluginHost, themes: Themes, core: IpcEnvironment["core"]): Omit<Bootstrap, "windowVisible"> {
  return {
    // Also in `app`: the page runtime reads these, the settings UI the copies there.
    version: app.getVersion(),
    platform: process.platform,
    plugins: plugins.states(),
    meta: plugins.meta(),
    errors: plugins.errors(),
    statuses: plugins.statuses(),
    core: core.states(),
    app: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      channel,
      commit,
      build: buildLabel(),
      copyright,
    },
    themes: themes.state(),
    language: plugins.i18n?.language ?? "en",
    strings: plugins.i18n?.strings ?? {},
    catalog: pluginCatalog(plugins),
  };
}

/** Plugins in settings-UI form, with translated names and descriptions where they exist. */
function pluginCatalog({ plugins, t }: PluginHost): PluginInfo[] {
  return plugins.map((plugin) => {
    const description = plugin.description ? t(`plugins.${plugin.id}.description`, plugin.description) : undefined;
    const actions = pluginActions(plugin).map(([name, action]) => {
      const key = `plugins.${plugin.id}.actions.${name}`;
      const actionDescription = action.description ? t(`${key}.description`, action.description) : undefined;
      return { name, label: t(`${key}.label`, action.label), ...(actionDescription ? { description: actionDescription } : {}) };
    });
    return {
      id: plugin.id,
      name: t(`plugins.${plugin.id}.name`, plugin.name),
      ...(description ? { description } : {}),
      config: plugin.config ?? {},
      ...(actions.length > 0 ? { actions } : {}),
    };
  });
}
