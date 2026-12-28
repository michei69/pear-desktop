import { app, bench } from "@hona/strobe";

const YTM_ORIGIN = "https://music.\u0079\u006f\u0075\u0074\u0075\u0062\u0065.com";
const TEST_TRACK_A = "dQw4w9WgXcQ";
const TEST_TRACK_B = "jNQXAC9IVRw";

const HEAVY_PLUGINS = {
  "synced-lyrics": { enabled: true },
  "ambient-mode": { enabled: true },
  "album-color-theme": { enabled: true },
  downloader: { enabled: true },
  "in-app-menu": { enabled: true },
};

const baseConfig = (plugins: Record<string, { enabled: boolean }>) => ({
  plugins,
  options: {},
  "window-size": { width: 1280, height: 800 },
  __internal__: { migrations: { version: "4.0.0" } },
});

export default bench({
  targets: {
    default: app("pear-desktop", {
      name: "Default plugins",
      viewport: { width: 1280, height: 800 },
      files: {
        "user-data/config.json": baseConfig({}),
      },
    }),
    heavy: app("pear-desktop", {
      name: "Heavy plugins",
      viewport: { width: 1280, height: 800 },
      files: {
        "user-data/config.json": baseConfig(HEAVY_PLUGINS),
      },
    }),
  },
  cases: {
    launch: {
      primary: "launch.ready",
      metrics: ["cpu.work", "memory.app.private"],
      launch: {
        until: ".pear-settings-entry",
        timeout: 30_000,
      },
    },
    idle: {
      primary: "main.work",
      metrics: ["cpu.work", "cpu.renderer", "cpu.browser", "main.style", "main.layout", "main.paint", "memory.app.private", "js.heap.used"],
      run: async ({ page }) => {
        await page.wait(2000);
      },
    },
    scroll: {
      primary: "main.busy",
      metrics: ["cpu.work", "main.work", "main.style", "main.layout", "main.paint", "frames.renderer.p95"],
      run: async ({ page }) => {
        await page.scroll("#layout", { by: 1600, speed: 2400 });
      },
      reset: async ({ page }) => {
        await page.scroll("#layout", { by: -1600, speed: 8000 });
      },
    },
    "settings-open-and-search": {
      primary: "main.work",
      metrics: ["cpu.work", "main.style", "main.layout", "main.paint", "memory.app.private"],
      run: async ({ page }) => {
        await page.press("Control+,");
        await page.waitFor('pear-settings >>> input[type="search"]', { until: "frame" });
        await page.type('pear-settings >>> input[type="search"]', "lyrics", { delay: 60 });
        await page.wait(250);
      },
      reset: async ({ page }) => {
        await page.press("Escape");
        await page.wait(300);
      },
    },
    "settings-plugins-scroll": {
      primary: "main.work",
      metrics: ["cpu.work", "main.style", "main.layout", "main.paint", "memory.app.private"],
      run: async ({ page }) => {
        await page.press("Control+,");
        await page.waitFor("pear-settings >>> .nav", { until: "frame" });
        await page.click("pear-settings >>> .nav-item text=Plugins", { until: "frame" });
        await page.waitFor("pear-settings >>> [data-plugin]", { until: "frame" });
        await page.scroll("pear-settings >>> .body", { by: 1400, speed: 2800 });
      },
      reset: async ({ page }) => {
        await page.press("Escape");
        await page.wait(300);
      },
    },
    "player-track-switch": {
      primary: "main.work",
      metrics: ["cpu.work", "main.style", "main.layout", "main.paint", "memory.app.private", "js.heap.used"],
      // Live media playback state advances between runs.
      resetCheck: false,
      run: async ({ page }) => {
        await page.goto(`${YTM_ORIGIN}/watch?v=${TEST_TRACK_A}`, { until: "idle" });
        await page.waitFor("ytmusic-player-bar", { timeout: 25_000 });
        await page.wait(1500);
        await page.goto(`${YTM_ORIGIN}/watch?v=${TEST_TRACK_B}`, { until: "idle" });
        await page.waitFor("ytmusic-player-bar", { timeout: 25_000 });
        await page.wait(1500);
      },
      reset: async ({ page }) => {
        await page.goto(`${YTM_ORIGIN}/`, { until: "idle" });
        await page.waitFor(".pear-settings-entry", { timeout: 25_000 });
      },
    },
  },
  async setup({ page }) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await page.waitFor(".pear-settings-entry", { timeout: 30_000 });
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!message.includes("Cannot find default execution context") || attempt === 4) throw error;
        await page.wait(500);
      }
    }
    await page.idle();
  },
});
