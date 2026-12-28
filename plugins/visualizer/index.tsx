/** @jsxImportSource @pear/sdk */
import { definePlugin } from "@pear/sdk";
import { css } from "@pear/sdk/macros" with { type: "macro" };
import { DEFAULT_PRESET, schema, type Renderer, type Stage } from "./config.ts";
import { artworkPalette } from "./palette.ts";
import { barsRenderer } from "./renderers/bars.ts";
import { butterchurnRenderer } from "./renderers/butterchurn.ts";
import { circlesRenderer } from "./renderers/circles.ts";
import { discoBallRenderer } from "./renderers/disco-ball.ts";
import { experimentalRenderer } from "./renderers/experimental.ts";
import { retroBarsRenderer } from "./renderers/retro-bars.ts";
import { snowfallRenderer } from "./renderers/snowfall.ts";
import { spiderVerseRenderer } from "./renderers/spider-verse.ts";
import { vudioRenderer } from "./renderers/vudio.ts";
import { waveRenderer } from "./renderers/wave.ts";
import { wavyRenderer } from "./renderers/wavy.ts";

const RENDERERS: Record<Stage["ctx"]["config"]["type"], (stage: Stage) => Renderer | undefined | Promise<Renderer | undefined>> = {
  butterchurn: butterchurnRenderer,
  vudio: vudioRenderer,
  wave: waveRenderer,
  wavy: wavyRenderer,
  bars: barsRenderer,
  circles: circlesRenderer,
  experimental: experimentalRenderer,
  "spider-verse": spiderVerseRenderer,
  "disco-ball": discoBallRenderer,
  snowfall: snowfallRenderer,
  "retro-bars": retroBarsRenderer,
};

export default definePlugin({
  id: "visualizer",
  name: "Visualizer",
  description: "Shows a music visualizer in place of the album art on the player page.",
  config: schema,
  style: css`
    .pear-visualizer {
      position: absolute;
      inset: 0;
      z-index: 1;
      width: 100%;
      height: 100%;
      background: #000;
      pointer-events: none;
    }
  `,
  host: {
    start(ctx) {
      // The app menu holds one flat item per plugin, so open the settings card
      // where the dropdown is.
      ctx.addMenuItem({
        label: ctx.t("plugins.visualizer.menu.settings", "Visualizer settings"),
        click: () => ctx.openSettings(),
      });
    },
    commands: {
      async butterchurn() {
        // The visualizer's libraries are ~1 MB of raw JavaScript; keep them out
        // of the startup bundle and load one when its renderer is picked.
        return (await import("butterchurn/dist/butterchurn.min.js?raw")).default;
      },
      async preset(name: string) {
        presets ??= evaluatePresets((await import("butterchurn-presets/dist/base.min.js?raw")).default);
        return presets[name] ?? presets[DEFAULT_PRESET];
      },
      async vudio() {
        return (await import("vudio/umd/vudio.js?raw")).default;
      },
      async wave() {
        return (await import("@foobar404/wave/dist/bundle.js?raw")).default;
      },
    },
  },
  page: async (ctx) => {
    const graph = await ctx.audio();
    const container = await ctx.waitFor("player.container");
    const canvas = (<canvas class="pear-visualizer" />) as HTMLCanvasElement;
    // YTM re-renders the player; `mount` puts the canvas back in the new one.
    ctx.mount(canvas, "player.container", "prepend");
    const current = () => ctx.$("player.container") ?? container;
    let frame = 0;
    ctx.onCleanup(() => {
      cancelAnimationFrame(frame);
      canvas.remove();
    });

    const size = () => {
      const ratio = window.devicePixelRatio || 1;
      const player = current();
      return { width: Math.ceil(player.clientWidth * ratio), height: Math.ceil(player.clientHeight * ratio) };
    };
    // The ThemeSong visualizers follow the artwork; the palette object keeps
    // itself current across track changes.
    if (ctx.signal.aborted) return;
    const palette = artworkPalette(ctx);
    const renderer = await RENDERERS[ctx.config.type]({ ctx, graph, canvas, palette, size });
    // Stopped while the renderer loaded: the cleanup above already ran, so no loop.
    if (!renderer || ctx.signal.aborted) return;

    // Zero-sized while the player page is closed or in the mini player; known from here
    // rather than read every frame (reading layout each frame forces a layout).
    let shown = false;
    const observer = new ResizeObserver(() => {
      const { width, height } = size();
      shown = width > 0 && height > 0;
      if (shown) renderer.resize(width, height);
      syncLoop();
    });
    let observed = container;
    observer.observe(container);
    ctx.onCleanup(() => observer.disconnect());
    // If YTM replaces the player, watch its replacement (and resize to it).
    ctx.observe("app.player_page_slot", { childList: true, subtree: true }, () => {
      const next = current();
      if (next === observed) return;
      observed = next;
      observer.disconnect();
      observer.observe(next);
      const { width, height } = size();
      shown = width > 0 && height > 0;
      if (shown) renderer.resize(width, height);
      syncLoop();
    });

    // One frame loop drives every visualizer while the player page and window
    // are on screen. Off screen it stops completely (and pauses the libraries
    // that animate themselves) instead of waking every frame to draw nothing.
    const shouldRun = () => shown && ctx.isWindowVisible();
    let running = false;
    let lastFrame = 0;
    const tick = (time = 0) => {
      if (!shouldRun()) {
        running = false;
        renderer.pause?.();
        return;
      }
      // performance.visualQuality: cap the visualizer at 30 fps.
      if (ctx.core("performance").visualQuality && time - lastFrame < 1000 / 30) {
        frame = requestAnimationFrame(tick);
        return;
      }
      lastFrame = time;
      renderer.render?.();
      frame = requestAnimationFrame(tick);
    };
    const syncLoop = () => {
      if (!renderer) return;
      if (shouldRun() && !running) {
        running = true;
        renderer.resume?.();
        if (renderer.render) frame = requestAnimationFrame(tick);
      } else if (!shouldRun() && running) {
        running = false;
        cancelAnimationFrame(frame);
        frame = 0;
        renderer.pause?.();
      }
    };
    ctx.onWindowVisibility(syncLoop);
    if (!shouldRun()) renderer.pause?.();
    syncLoop();
  },
});

// Host: the parsed preset pack, kept across restarts.
let presets: Record<string, unknown> | undefined;

/** The preset pack is a UMD bundle that expects a browser-like `self`. */
function evaluatePresets(source: string): Record<string, unknown> {
  const module: { exports: { default?: Record<string, unknown> } } = { exports: {} };
  // oxlint-disable-next-line typescript/no-implied-eval -- preset packs are the feature
  new Function("module", "exports", "self", source)(module, module.exports, globalThis);
  return module.exports.default ?? {};
}
