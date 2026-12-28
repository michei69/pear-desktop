// Persistent settings: pear-desktop's config.json in userData, in its layout,
// so existing installs keep their settings:
//
//   plugins.<id>        { enabled, ...config }      (the API server: plugins.api-server)
//   options.*           the core sections (general, window, appearance, performance,
//                       advanced, site); the settings dialog's own options are at
//                       plugins.settings-ui and the performance switches at
//                       options.performanceMode
//   url, window-size, window-position, window-maximized
//   __internal__.migrations.version                 like electron-store
//
// Values are normalized against their schema on load, so stale or hand-edited
// ones fall back to defaults instead of crashing anything. Keys this version
// doesn't know are kept, for older versions and future migrations.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AnyPlugin, type ConfigOf, type ConfigShape, isEnabledByDefault, normalizeConfig } from "@pear/sdk";
import { CORE_SECTIONS, type CoreSection } from "@pear/sdk/core-config";
import type { PluginState } from "@pear/sdk/protocol";
import { defaultUpdateChannel } from "./app-info.ts";
import { isRecord, type MigratedFiles, type StoredConfig } from "./migrations/helpers.ts";
import { migrate } from "./migrations/index.ts";

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

/**
 * The theme options in `options`, apart from the settings sections: the selected
 * folder theme, each theme's preset pick and palette edits, the hashes of the
 * scripts the user consented to, and whether the first-run theme was seeded.
 */
export interface ThemeSettings {
  theme: string;
  themePresets: Record<string, string>;
  themeOverrides: Record<string, Record<string, string>>;
  themeConsent: Record<string, string>;
  themesSeeded: boolean;
}

type CoreConfigs = { [K in CoreSection]: ConfigOf<(typeof CORE_SECTIONS)[K]> };
type Json = Record<string, unknown>;

export const CONFIG_FILE = "config.json";
/** The API server is a core section, still stored in its old plugin entry. */
const API_SERVER_PLUGIN = "api-server";
/** Core sections whose fields live in a plugin entry instead of `options`. */
const PLUGIN_SECTIONS: Partial<Record<CoreSection, string>> = { apiServer: API_SERVER_PLUGIN, settingsUi: "settings-ui" };
/** Core sections stored as a nested `options` object instead of flat options. */
const NESTED_SECTIONS: Partial<Record<CoreSection, string>> = { performance: "performanceMode" };
const WRITE_DELAY_MS = 300;

export class Settings {
  readonly path: string;
  #data: StoredConfig;
  #definitions: Map<string, AnyPlugin>;
  #plugins = new Map<string, PluginState>();
  #core: CoreConfigs;
  #coreListeners = new Set<(section: CoreSection) => void>();
  #writeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped on every change; lets consumers cache derived state (plugin states). */
  #version = 0;

  constructor(userData: string, plugins: readonly AnyPlugin[], appVersion: string, platform: string = process.platform) {
    this.path = join(userData, CONFIG_FILE);
    const { config, migrated, files } = migrate(readJson(this.path), appVersion);
    this.#data = config;
    writeMissingFiles(userData, files);
    this.#core = Object.fromEntries(
      Object.entries(CORE_SECTIONS).map(([name, shape]) => [name, normalizeConfig(shape, this.#coreSource(name as CoreSection))]),
    ) as CoreConfigs;
    this.#definitions = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    // A beta build follows the beta channel until the user picks one.
    const storedChannel = this.#data.options?.updateChannel;
    if (storedChannel !== "beta" && storedChannel !== "stable" && defaultUpdateChannel() === "beta") {
      this.#core.general = { ...this.#core.general, updateChannel: "beta" };
      this.#data.options = { ...this.#data.options, updateChannel: "beta" };
      this.#scheduleWrite();
    }
    for (const plugin of plugins) {
      const entry = this.#data.plugins?.[plugin.id];
      this.#plugins.set(plugin.id, {
        enabled: typeof entry?.enabled === "boolean" ? entry.enabled : isEnabledByDefault(plugin, platform),
        config: plugin.config ? normalizeConfig(plugin.config, entry) : {},
      });
    }
    // Persist a migration right away, so it never runs twice.
    if (migrated) this.#write();
  }

  plugin(id: string): PluginState | undefined {
    return this.#plugins.get(id);
  }

  allPlugins(): Record<string, PluginState> {
    return Object.fromEntries(this.#plugins);
  }

  setPlugin(plugin: AnyPlugin, patch: { enabled?: boolean; config?: Record<string, unknown> }): PluginState {
    const current = this.#plugins.get(plugin.id) ?? { enabled: false, config: {} };
    const next: PluginState = {
      enabled: patch.enabled ?? current.enabled,
      config: plugin.config ? normalizeConfig(plugin.config, { ...current.config, ...patch.config }) : {},
    };
    this.#plugins.set(plugin.id, next);
    this.#putPlugin(plugin.id, { enabled: next.enabled, ...next.config });
    return next;
  }

  core<K extends CoreSection>(section: K): CoreConfigs[K] {
    return this.#core[section];
  }

  /** Changes since the object was created; derived caches key on it. */
  get version() {
    return this.#version;
  }

  allCore(): CoreConfigs {
    return this.#core;
  }

  /** The stored config.json, for the API server's config endpoints. */
  all(): StoredConfig {
    return this.#data;
  }

  /**
   * Deep-merges a config patch into config.json, replacing arrays. Known core
   * sections and plugin configs are normalized afterwards, unknown keys survive.
   */
  patch(values: Json): StoredConfig {
    const coreBefore = structuredClone(this.#core);
    this.#data = mergeJson(this.#data, values) as StoredConfig;
    for (const [name, shape] of Object.entries(CORE_SECTIONS)) {
      this.#core[name as CoreSection] = normalizeConfig(shape, this.#coreSource(name as CoreSection)) as never;
    }
    for (const [id, plugin] of this.#definitions) {
      const entry = this.#data.plugins?.[id];
      this.#plugins.set(id, {
        enabled: typeof entry?.enabled === "boolean" ? entry.enabled : (this.#plugins.get(id)?.enabled ?? false),
        config: plugin.config ? normalizeConfig(plugin.config, entry) : {},
      });
    }
    this.#scheduleWrite();
    for (const name of Object.keys(CORE_SECTIONS) as CoreSection[]) {
      if (JSON.stringify(coreBefore[name]) === JSON.stringify(this.#core[name])) continue;
      for (const listener of this.#coreListeners) {
        try {
          listener(name);
        } catch (error) {
          console.error(`[pear] a core-config listener for ${name} failed`, error);
        }
      }
    }
    return this.#data;
  }

  setCore<K extends CoreSection>(section: K, patch: Partial<CoreConfigs[K]>): CoreConfigs[K] {
    const shape: ConfigShape = CORE_SECTIONS[section];
    const next = normalizeConfig(shape, { ...this.#core[section], ...patch }) as CoreConfigs[K];
    this.#core[section] = next;
    const plugin = PLUGIN_SECTIONS[section];
    const nested = NESTED_SECTIONS[section];
    if (plugin) this.#putPlugin(plugin, next);
    else if (nested) {
      // Keep the object's keys this version doesn't know, like the flat options.
      const options = this.#data.options ?? (this.#data.options = {});
      const current = options[nested];
      options[nested] = { ...(isRecord(current) ? current : {}), ...next };
      this.#scheduleWrite();
    } else {
      this.#data.options = { ...this.#data.options, ...next };
      this.#scheduleWrite();
    }
    for (const listener of this.#coreListeners) {
      // One plugin's failing listener must not starve the others or escape into the caller.
      try {
        listener(section);
      } catch (error) {
        console.error(`[pear] a core change listener for "${section}" failed`, error);
      }
    }
    return next;
  }

  /** The theme options; keys a stored config omits read as unset. */
  themeConfig(): ThemeSettings {
    const options = this.#data.options ?? {};
    return {
      theme: typeof options.theme === "string" ? options.theme : "",
      themePresets: stringRecord(options.themePresets),
      themeOverrides: paletteRecord(options.themeOverrides),
      themeConsent: stringRecord(options.themeConsent),
      themesSeeded: options.themesSeeded === true,
    };
  }

  setThemeConfig(patch: Partial<ThemeSettings>) {
    this.#data.options = { ...this.#data.options, ...patch };
    this.#scheduleWrite();
  }

  /** `options.themes`, the legacy CSS-file list from before folder themes. */
  legacyThemeCss(): string[] {
    const legacy = this.#data.options?.themes;
    return Array.isArray(legacy) ? legacy.filter((path): path is string => typeof path === "string") : [];
  }

  /** Drops the legacy list once it is a theme folder; a no-op afterwards. */
  clearLegacyThemeCss() {
    if (!this.#data.options || !("themes" in this.#data.options)) return;
    const { themes: _themes, ...rest } = this.#data.options;
    this.#data.options = rest;
    this.#scheduleWrite();
  }

  /** Hears every change of a core section; returns the unsubscribe. */
  onCoreChange(listener: (section: CoreSection) => void) {
    this.#coreListeners.add(listener);
    return () => void this.#coreListeners.delete(listener);
  }

  get window(): WindowState | undefined {
    const size = this.#data["window-size"];
    if (!isRecord(size) || typeof size.width !== "number" || typeof size.height !== "number") return undefined;
    const position = placedPosition(this.#data["window-position"]);
    return {
      width: size.width,
      height: size.height,
      ...position,
      maximized: this.#data["window-maximized"] === true,
    };
  }

  set window(state: WindowState) {
    this.#data["window-size"] = { width: state.width, height: state.height };
    if (state.x !== undefined && state.y !== undefined) this.#data["window-position"] = { x: state.x, y: state.y };
    this.#data["window-maximized"] = state.maximized;
    this.#scheduleWrite();
  }

  /**
   * The last playing track's URL, in the `url` key: the startup toggle reopens
   * it. Written as tracks change (see index.ts), flushed on quit.
   */
  get lastPlayback(): string | undefined {
    return typeof this.#data.url === "string" ? this.#data.url : undefined;
  }

  set lastPlayback(url: string) {
    if (this.#data.url === url) return;
    this.#data.url = url;
    this.#scheduleWrite();
  }

  /** Whether the user was told how to bring back the hidden menu bar (options.hideMenuWarned). */
  get hideMenuWarned() {
    return isRecord(this.#data.options) && this.#data.options.hideMenuWarned === true;
  }

  set hideMenuWarned(warned: boolean) {
    this.#data.options = { ...this.#data.options, hideMenuWarned: warned };
    this.#scheduleWrite();
  }

  /** Writes pending changes immediately (on quit). */
  flush() {
    if (this.#writeTimer === undefined) return;
    clearTimeout(this.#writeTimer);
    this.#write();
  }

  #coreSource(section: CoreSection): unknown {
    const plugin = PLUGIN_SECTIONS[section];
    if (plugin) return this.#data.plugins?.[plugin];
    const nested = NESTED_SECTIONS[section];
    if (nested) {
      const value = this.#data.options?.[nested];
      // Older profiles stored a boolean here; read it as all parts on.
      return typeof value === "boolean" ? { flags: value, css: value, animations: value, plugins: value } : value;
    }
    return this.#data.options;
  }

  #putPlugin(id: string, values: Json) {
    // Keep keys this version doesn't know (an older version's, say).
    this.#data.plugins = { ...this.#data.plugins, [id]: { ...this.#data.plugins?.[id], ...values } };
    this.#scheduleWrite();
  }

  #scheduleWrite() {
    this.#version += 1;
    clearTimeout(this.#writeTimer);
    this.#writeTimer = setTimeout(() => this.#write(), WRITE_DELAY_MS);
  }

  #write() {
    this.#writeTimer = undefined;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.tmp`;
    // Tabs, like electron-store writes it: the file is meant to stay readable
    // and editable by hand, outside the app.
    writeFileSync(temp, `${JSON.stringify(this.#data, null, "\t")}\n`);
    renameSync(temp, this.path);
  }
}

/** The string values of a stored record; other entries are dropped. */
function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** Per-theme palettes: a record of records of strings. */
function paletteRecord(value: unknown): Record<string, Record<string, string>> {
  if (!isRecord(value)) return {};
  const entries = Object.entries(value).map(([id, palette]) => [id, stringRecord(palette)] as const);
  return Object.fromEntries(entries);
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Objects merge key by key; everything else (arrays included) replaces. */
function mergeJson(base: unknown, patch: unknown): unknown {
  if (!isRecord(base) || !isRecord(patch)) return patch;
  const result: Json = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) continue;
    result[key] = mergeJson(base[key], value);
  }
  return result;
}

/** Files a migration created next to config.json, unless they exist already. */
function writeMissingFiles(userData: string, files: MigratedFiles) {
  for (const [name, contents] of Object.entries(files)) {
    const path = join(userData, name);
    if (!existsSync(path)) writeFileSync(path, JSON.stringify(contents));
  }
}

/** The saved window position, unless the OS is to place the window. */
function placedPosition(position: unknown): { x: number; y: number } | undefined {
  if (!isRecord(position)) return undefined;
  const { x, y } = position;
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  // -1/-1 means "let the OS place it".
  if (x === -1 && y === -1) return undefined;
  return { x, y };
}

function readJson(path: string): StoredConfig | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // Not there yet: a fresh profile.
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) return parsed as StoredConfig;
  } catch {
    // Damaged; kept below.
  }
  keepDamaged(path);
  return undefined;
}

/** A config.json that can't be read is about to be replaced by defaults; keep it next to it, to recover settings by hand. */
function keepDamaged(path: string) {
  const backup = `${path}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    copyFileSync(path, backup);
    console.warn(`[pear] ${path} couldn't be read; starting from defaults, the old file is at ${backup}`);
  } catch (error) {
    console.error(`[pear] ${path} couldn't be read, nor kept`, error);
  }
}
