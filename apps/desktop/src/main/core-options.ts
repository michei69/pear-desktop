// The core settings sections the app applies itself (the API server applies
// its own): their state for the settings UI and the page, and the options that
// take effect live.

import { app, dialog, type BrowserWindow } from "electron";
import type { CoreSection } from "@pear/sdk/core-config";
import type { Translate } from "@pear/sdk/i18n";
import type { CoreState } from "@pear/sdk/protocol";
import { syncShortcutIcons } from "./app-identity.ts";
import type { Settings } from "./config.ts";
import { type MainWindow, windowTitle } from "./main-window.ts";
import { applyHideMenu, syncMenu } from "./menu.ts";
import { Themes } from "./themes.ts";
import { isBetaVersion } from "./version.ts";
import { alive, appIcon } from "./windows.ts";

export type AppSection = Exclude<CoreSection, "apiServer">;

export interface CoreOptionsEnvironment {
  /** The update manager, for an immediate check after a channel or auto-updates change. */
  updates?: { channelChanged(): void };
  /** Rebuilds the native menu, whose radios and checkboxes mirror these options. */
  refreshMenu?(): void;
  /** Rebuilds artwork that plugins draw from core settings (the tray). */
  refreshTrayIcons?(): void;
  /** Restarts the app, for the "restart on config changes" option. */
  restart?(): void;
}

export class CoreOptions {
  readonly themes: Themes;
  #settings: Settings;
  #mainWindow: MainWindow;
  #t: Translate;
  #env: CoreOptionsEnvironment;
  /** The last "Use Music's icons" value the shortcuts were synced to. */
  #shortcutIcons: boolean | undefined;

  constructor(
    settings: Settings,
    t: Translate,
    mainWindow: MainWindow,
    onThemesImported: () => void,
    environment: CoreOptionsEnvironment = {},
  ) {
    this.#settings = settings;
    this.#mainWindow = mainWindow;
    this.#t = t;
    this.#env = environment;
    this.themes = new Themes(
      settings,
      t,
      () => {
        mainWindow.send({ type: "themes", state: this.themes.state() });
      },
      onThemesImported,
    );
  }

  /** Reads, migrates and watches the theme folders. */
  start() {
    this.themes.start();
  }

  stop() {
    this.themes.stop();
  }

  /** A section's state for the settings UI and the page. */
  state(section: AppSection): CoreState {
    return { config: this.#settings.core(section) };
  }

  states(): Record<AppSection, CoreState> {
    return {
      general: this.state("general"),
      window: this.state("window"),
      appearance: this.state("appearance"),
      performance: this.state("performance"),
      settingsUi: this.state("settingsUi"),
      advanced: this.state("advanced"),
      site: this.state("site"),
    };
  }

  /** Applies the options that take effect live. */
  apply(section: CoreSection) {
    if (section === "window") this.#applyWindow();
    else if (section === "appearance") this.#applyAppearance();
    else if (section === "performance") this.#applyPerformance();
  }

  /**
   * Changes options like the settings UI does (and tells it); false when a
   * refused beta→stable switch changed nothing, so the control can reset itself.
   */
  async set(section: AppSection, patch: Record<string, unknown>): Promise<boolean> {
    if (section === "general" && patch.updateChannel === "stable") {
      const current = this.#settings.core("general").updateChannel;
      if (current !== "stable" && isBetaVersion(app.getVersion()) && !(await this.#confirmDowngrade())) return false;
    }
    const previous = section === "general" ? this.#settings.core("general") : undefined;
    this.#settings.setCore(section, patch);
    this.apply(section);
    this.#mainWindow.send({ type: "core-state", section, state: this.state(section) });
    if (previous) {
      const next = this.#settings.core("general");
      if (previous.updateChannel !== next.updateChannel || previous.autoUpdates !== next.autoUpdates) {
        // The update manager checks on the new channel right away; the menu mirrors the new values.
        this.#env.updates?.channelChanged();
        this.#env.refreshMenu?.();
      }
    }
    // options.restartOnConfigChanges: applied every change by relaunching. Read
    // after the write, so the change that turns the option off does not restart.
    if (this.#settings.core("advanced").restartOnConfigChanges) this.#env.restart?.();
    return true;
  }

  /** Warns before a beta build switches to stable: a downgrade runs no migrations back. */
  async #confirmDowngrade() {
    const options: Electron.MessageBoxOptions = {
      type: "warning",
      buttons: [
        this.#t("main.dialog.downgrade-warning.cancel", "Cancel"),
        this.#t("main.dialog.downgrade-warning.confirm", "Switch to stable"),
      ],
      title: this.#t("main.dialog.downgrade-warning.title", "Switch back to stable?"),
      message: this.#t("main.dialog.downgrade-warning.message", "This beta build is newer than the latest stable release."),
      detail: this.#t(
        "main.dialog.downgrade-warning.detail",
        "Switching back can reset some settings: going from a newer version to an older one runs no migrations and can leave newer settings unreadable.",
      ),
      defaultId: 0,
      cancelId: 0,
    };
    const window = alive(this.#mainWindow.window);
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return response === 1;
  }

  #applyWindow() {
    const options = this.#settings.core("window");
    syncMenu(options.alwaysOnTop);
    const window = this.#mainWindow.window;
    if (!window) return;
    window.setAlwaysOnTop(options.alwaysOnTop);
    window.setTitle(windowTitle(this.#settings, window));
    if (process.platform !== "darwin") {
      applyHideMenu(window, options.hideMenu);
      if (options.hideMenu && !this.#settings.hideMenuWarned) this.#warnHiddenMenu(window);
    }
    if (process.platform === "win32" || process.platform === "darwin") {
      app.setLoginItemSettings({ openAtLogin: options.startAtLogin, args: [] });
    }
  }

  /** Once: how to show the menu bar again. */
  #warnHiddenMenu(window: BrowserWindow) {
    this.#settings.hideMenuWarned = true;
    void dialog.showMessageBox(window, {
      type: "info",
      title: this.#t("main.dialog.hide-menu-enabled.title", "Hide Menu Enabled"),
      message: this.#t("main.dialog.hide-menu-enabled.message", "Hide Menu is enabled"),
      detail: this.#t("main.dialog.hide-menu-enabled.detail", "Menu is hidden, use 'Alt' to show it (or 'Escape' if using In-App Menu)"),
    });
  }

  #applyPerformance() {
    // Chromium can be told at runtime, so the switch applies without a restart.
    // The flag means "may throttle when hidden" (Electron's default); the app's
    // default is to not throttle, and the switch opts in.
    const performance = this.#settings.core("performance");
    this.#mainWindow.window?.webContents.setBackgroundThrottling(performance.backgroundThrottle === true);
  }

  #applyAppearance() {
    // The page applies the rest itself (core-state events); the icon option also
    // swaps the native window/Dock artwork and the tray plugin's icons.
    const useYtmIcons = this.#settings.core("appearance").useYtmIcons;
    const icon = appIcon(useYtmIcons);
    const window = this.#mainWindow.window;
    if (process.platform === "darwin") app.dock?.setIcon(icon);
    else window?.setIcon(icon);
    this.#env.refreshTrayIcons?.();
    // Windows shortcuts carry their own icon; they follow the option (and are
    // synced once at launch, after the Start Menu shortcut exists).
    if (useYtmIcons !== this.#shortcutIcons) {
      this.#shortcutIcons = useYtmIcons;
      void syncShortcutIcons(useYtmIcons).catch((error) => console.warn("[pear] couldn't sync the shortcut icons:", error));
    }
  }
}
