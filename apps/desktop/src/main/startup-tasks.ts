// What runs around startup besides building the app: the command line switches
// (before the app is ready), the proxy (before the first request), and the
// cache clearing (a while after the window is up).

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type App, session } from "electron";
import type { Settings } from "./config.ts";
import type { PluginHost } from "./plugins.ts";
import { registerSettingsScheme } from "./settings-window.ts";

/** Clear the cache once the page has settled. */
const CLEAR_CACHE_DELAY_MS = 20_000;

/**
 * Chromium features the app asks for on every platform: SharedArrayBuffer for
 * the downloader's wasm, overlay scrollbars, native Wayland windows, and the
 * memory features that hand memory back under pressure.
 */
const BASE_ENABLED_FEATURES = [
  "SharedArrayBuffer",
  "OverlayScrollbar",
  "UseOzonePlatform",
  "WaylandWindowDecorations",
  "MemoryPurgeOnFreeze",
  "ReleaseResourceStrongReferencesOnMemoryPressure",
  "DeferSpeculativeRFHCreation",
];

/**
 * Chromium features turned off: FluentScrollbar is the desktop-style scrollbar
 * that OverlayScrollbar replaces, and the app never does browser-style
 * navigations, so the back/forward and prerender machinery is dead weight.
 */
const BASE_DISABLED_FEATURES = ["FluentScrollbar", "BackForwardCache", "Prerender2"];

/**
 * AVFoundation exposes the system's Spatial Audio controls for compatible
 * headphones. Chromium only switches to it reliably on macOS 27 and later.
 */
export function macSpatialAudioFeature(platform = process.platform, version = process.getSystemVersion()): string | undefined {
  if (platform !== "darwin") return;
  return Number.parseInt(version, 10) >= 27 ? "MacAVFoundationPlayback" : undefined;
}

/** Must run before `app.whenReady()`. */
export function beforeReady(app: App, settings: Settings, plugins: PluginHost, smtcLoaded = false) {
  const advanced = settings.core("advanced");
  if (advanced.disableHardwareAcceleration) app.disableHardwareAcceleration();
  registerSettingsScheme();
  const features = plugins.beforeReady(app);
  // Keep flags another part of the launch already set: a second appendSwitch silences the first.
  const existing = app.commandLine.getSwitchValue("enable-features").split(",");
  const existingDisabled = app.commandLine.getSwitchValue("disable-features").split(",");
  const enabled = new Set([...existing.filter(Boolean), ...BASE_ENABLED_FEATURES, ...features.enabled]);
  const disabled = new Set([...existingDisabled.filter(Boolean), ...BASE_DISABLED_FEATURES, ...features.disabled]);
  const spatialAudio = macSpatialAudioFeature();
  if (spatialAudio) enabled.add(spatialAudio);
  // node-smtc replaces Chromium's media session on Windows (see index.ts).
  for (const feature of smtcDisabledFeatures(smtcLoaded)) disabled.add(feature);
  // One switch per list: a second appendSwitch silences the first.
  app.commandLine.appendSwitch("enable-features", [...enabled].join(","));
  app.commandLine.appendSwitch("disable-features", [...disabled].join(","));
  console.info(`[pear] chromium features: +${[...enabled].join(",")} -${[...disabled].join(",")}`);
}

/**
 * Chromium's own media session is the fallback when the optional node-smtc
 * addon is missing or fails to build; disabling it without a working
 * replacement would leave Windows with no media keys at all.
 */
export function smtcDisabledFeatures(addonLoaded: boolean) {
  return addonLoaded ? ["HardwareMediaKeyHandling", "MediaSessionService"] : [];
}

/** The Proxy plugin: while on, it owns the session's proxy. */
export const PROXY_PLUGIN = "auth-proxy-adapter";

/**
 * advanced.proxy, from the first request on (and again when the Proxy plugin is
 * turned off). The Proxy plugin (which also handles credentials) takes precedence
 * when it's enabled.
 */
export async function applyProxy(settings: Settings) {
  const proxy = settings.core("advanced").proxy;
  const pluginEnabled = Boolean(settings.plugin(PROXY_PLUGIN)?.enabled);
  if (!proxy.trim() || pluginEnabled) return;
  try {
    // Plugin windows with their own partition (the scrobbler's Last.fm sign-in)
    // need it too; the --proxy-server switch was process-wide.
    for (const targetSession of [session.defaultSession, session.fromPartition("persist:pear-lastfm")]) {
      await targetSession.setProxy({ mode: "fixed_servers", proxyRules: proxy.trim() });
      // Connections opened before keep their old route otherwise (after the Proxy plugin was turned off).
      await targetSession.closeAllConnections();
    }
    console.info(`[pear] using proxy ${proxy.trim()}`);
  } catch (error) {
    console.error(`[pear] invalid proxy "${proxy}":`, error);
  }
}

/**
 * Code caches are keyed to the built renderer bundle, so after an app update the
 * old blobs are dead weight; drop them once per version (a cache-version marker).
 */
export async function clearStaleCodeCaches(app: App) {
  const marker = join(app.getPath("userData"), "cache-version");
  const version = app.getVersion();
  let previous: string | undefined;
  try {
    previous = readFileSync(marker, "utf8");
  } catch {
    // First launch after install: no caches from an older bundle.
    try {
      writeFileSync(marker, version);
    } catch (error) {
      console.warn("[pear] could not write cache-version marker:", error);
    }
    return;
  }
  if (previous === version) return;
  try {
    await session.defaultSession.clearCodeCaches({});
  } catch (error) {
    console.error("[pear] failed to clear stale code caches:", error);
  }
  try {
    writeFileSync(marker, version);
  } catch (error) {
    console.warn("[pear] could not write cache-version marker:", error);
  }
}

export interface LaterTasksEnvironment {
  settings: Settings;
}

/** The cache clearing, after its delay. */
export function scheduleLaterTasks({ settings }: LaterTasksEnvironment) {
  if (!settings.core("advanced").autoResetAppCache) return;
  setTimeout(() => {
    console.info("[pear] clearing the app cache");
    void session.defaultSession.clearCache();
  }, CLEAR_CACHE_DELAY_MS);
}
