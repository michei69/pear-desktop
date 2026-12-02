import { join } from "node:path";
import type { FiltersEngine } from "@ghostery/adblocker";
import { type ConfigOf, definePlugin } from "@pear/sdk";
import { dialog, net } from "electron";
import { applyCosmetics } from "./cosmetics.ts";
import { type CosmeticsRequest, cosmetics, enableBlocking, loadEngine, type LoadedEngine } from "./engine.ts";
import { cachedSources, chooseLists, fetchSources, loadLocalLists, type FilterSource } from "./lists.ts";
import { blocklistsDir, showLocalLists, showMenu } from "./menu.ts";
import { installPruner } from "./prune.ts";
import { dismissPromos, hidePromoCss } from "./promo.ts";
import { needsBlocklists, schema } from "./schema.ts";
import { skipAds } from "./skip-ads.ts";

type Config = ConfigOf<typeof schema>;

const stats = { active: false, blocked: 0, lists: 0 };

/** What the page was built with: a change here needs a reload to fully apply. */
function profileKey(config: Config) {
  return JSON.stringify({
    blocker: config.blocker,
    customEnabled: config.customEnabled,
    ...(config.customEnabled
      ? {
          lists: config.additionalBlockLists,
          rules: config.additionalBlockListRules,
          disabledFiles: [...config.disabledLocalBlockLists].sort(),
          disableDefaultLists: config.disableDefaultLists,
        }
      : {}),
  });
}

export default definePlugin({
  id: "do-not-track",
  name: "Do Not Track",
  description: "Blocks tracking: strips ad and tracking data from the player, with lite, balanced or strict blocklists.",
  // On by default; profiles that turned it off stay off (the 4.0.0 migration keeps their choice).
  enabledByDefault: true,
  config: schema,
  actions: {
    localBlockLists: {
      label: "Local blocklists…",
      description: "Pick which files in the blocklists folder are loaded.",
    },
  },
  host: {
    async start(ctx) {
      let stopped = false;
      let generation = 0;
      let engine: FiltersEngine | undefined;
      let blocking = false;
      /** Profile changes apply one after another, so engine loads never race. */
      let queue = Promise.resolve();
      // Claimed only once a load lands: null means the last one failed (or never
      // ran), so the next config change retries instead of staying silently off.
      let currentProfile: string | null = null;
      let currentCache = ctx.config.cache;
      let prompting = false;
      engines.set(ctx, () => engine);
      ctx.onCleanup(() => engines.delete(ctx));

      const fetch = (url: string) => net.fetch(url);
      const cacheDir = (config: Config) => (config.cache ? join(ctx.app.getPath("userData"), "tb_cache") : undefined);
      const localDir = blocklistsDir(ctx);
      // Profile radios and the Custom submenu, in a popup.
      ctx.addMenuItem({
        label: ctx.t("plugins.do-not-track.menu.title", "Do Not Track…"),
        click: () => showMenu(ctx),
      });

      /** The curated list URLs, when custom lists want them. */
      const curatedFor = async (config: Config): Promise<readonly string[]> => {
        if (!config.customEnabled || config.disableDefaultLists) return [];
        const dir = cacheDir(config);
        if (dir) return cachedSources(dir);
        return (await fetchSources(fetch, undefined)) ?? (await cachedSources(undefined));
      };

      const sourcesFor = async (config: Config, curated: readonly string[]): Promise<FilterSource[]> => {
        const local = config.customEnabled ? await loadLocalLists(localDir, config.disabledLocalBlockLists) : [];
        return chooseLists(curated, local, {
          profile: config.blocker,
          customEnabled: config.customEnabled,
          disableDefaultLists: config.disableDefaultLists,
          additionalBlockLists: config.additionalBlockLists,
          additionalBlockListRules: config.additionalBlockListRules,
        });
      };

      /** Loads the config's lists and starts using them; false when they could not be loaded. */
      const apply = async (config: Config, run: number) => {
        try {
          const curated = await curatedFor(config);
          const next = await sourcesFor(config, curated);
          if (stopped || generation !== run) return false;
          if (next.length === 0) {
            engine = undefined;
            Object.assign(stats, { active: false, lists: 0 });
            return true;
          }

          const started = performance.now();
          const loaded = await loadEngine({ lists: next, cacheDir: cacheDir(config) });
          if (stopped || generation !== run) return false;
          engine = loaded.engine;
          if (!blocking) {
            // One registration for the plugin's lifetime: profile switches swap the
            // engine it reads, instead of leaving old listeners behind.
            blocking = true;
            enableBlocking(
              ctx.webRequest,
              () => engine,
              () => void stats.blocked++,
            );
          }
          Object.assign(stats, { active: true, lists: next.length });
          ctx.log.info(`${next.length} blocklist(s) ready in ${Math.round(performance.now() - started)}ms`);
          refresh(config, loaded, next, run).catch((error: unknown) => ctx.log.warn("could not refresh the blocklists", error));
          return true;
        } catch (error) {
          // The running engine keeps filtering; the caller leaves the profile
          // unclaimed so the next config change retries the load.
          ctx.log.error("could not load the blocklists", error);
          return false;
        }
      };

      /** Picks up a fresher cached engine and newly published curated lists. */
      async function refresh(config: Config, loaded: LoadedEngine, loadedLists: readonly FilterSource[], run: number) {
        const fresh = await loaded.refreshed;
        if (stopped || generation !== run) return;
        if (fresh) engine = fresh;
        if (!config.customEnabled || config.disableDefaultLists) return;

        const latest = await fetchSources(fetch, cacheDir(config));
        if (!latest || stopped || generation !== run) return;
        const next = await sourcesFor(config, latest);
        const unchanged =
          next.length === loadedLists.length &&
          next.every((list, i) => list.url === loadedLists[i]!.url && list.contents === loadedLists[i]!.contents);
        if (stopped || generation !== run || unchanged) return;
        const rebuilt = await loadEngine({ lists: next, cacheDir: cacheDir(config) });
        if (stopped || generation !== run) return;
        engine = rebuilt.engine;
        stats.lists = next.length;
        ctx.log.info(`blocklists updated (${next.length})`);
      }

      /** Asks once while a reload is pending; the engine already took the change. */
      const promptReload = async () => {
        if (prompting || stopped) return;
        prompting = true;
        try {
          const { response } = await dialog.showMessageBox(ctx.window, {
            type: "info",
            title: ctx.t("plugins.do-not-track.dialog.reload.title", "Reload page"),
            message: ctx.t("plugins.do-not-track.dialog.reload.message", "Do Not Track settings have changed."),
            detail: ctx.t(
              "plugins.do-not-track.dialog.reload.detail",
              "Network rules update without restarting the app. Reload the page to fully apply changes to page filters. " +
                "Playback may be interrupted. You can reload later.",
            ),
            buttons: [
              ctx.t("plugins.do-not-track.dialog.reload.reload-now", "Reload page now"),
              ctx.t("main.dialog.need-to-restart.buttons.later", "Later"),
            ],
            defaultId: 1,
            cancelId: 1,
          });
          if (response !== 0 || stopped) return;
          // A change queued while the dialog was open is applied first.
          await queue.catch(() => undefined);
          if (!stopped && !ctx.window.isDestroyed()) ctx.window.webContents.reload();
        } catch (error) {
          ctx.log.warn("could not show the reload prompt", error);
        } finally {
          prompting = false;
        }
      };

      // Registered before the first load: a change while it runs applies after it.
      ctx.onConfigChange((config) => {
        const key = profileKey(config);
        // A null profile means the last load failed (or never landed), so any
        // config change retries instead of silently staying off.
        const profileChanged = key !== currentProfile;
        const cacheChanged = config.cache !== currentCache;
        if (!profileChanged && !cacheChanged) return;
        currentCache = config.cache;
        const nextRun = ++generation;
        queue = queue
          .catch(() => undefined)
          .then(async () => {
            if (stopped || generation !== nextRun) return;
            let applied = true;
            if (needsBlocklists(config)) applied = await apply(config, nextRun);
            else {
              engine = undefined;
              Object.assign(stats, { active: false, lists: 0 });
            }
            if (stopped || generation !== nextRun) return;
            // Claimed only after the load landed; a failure clears it so the
            // next change tries again.
            currentProfile = applied ? key : null;
            // Cached engines move with the setting; page filters only with the profile.
            if (profileChanged) void promptReload();
          })
          .catch((error: unknown) => ctx.log.error("could not apply the new profile", error));
      });

      const run = ++generation;
      let applied = true;
      if (needsBlocklists(ctx.config)) {
        applied = await apply(ctx.config, run);
      } else {
        Object.assign(stats, { active: false, lists: 0 });
      }
      if (generation === run) currentProfile = applied ? profileKey(ctx.config) : null;

      return () => {
        stopped = true;
        generation++;
        engine = undefined;
        // The counters belong to this run, not to the module's lifetime.
        Object.assign(stats, { active: false, blocked: 0, lists: 0 });
      };
    },
    commands: {
      stats() {
        return { ...stats };
      },
      /** The blocklists' cosmetic filters for the page (null until the lists are loaded). */
      cosmetics(request: CosmeticsRequest) {
        const engine = engines.get(this)?.();
        if (!engine || this.config.cosmeticFilters === "off") return null;
        return cosmetics(engine, request, this.config.cosmeticFilters === "all");
      },
      /** The settings card's local-blocklist button. */
      localBlockLists() {
        showLocalLists(this);
      },
    },
  },
  page: {
    // Before YTM's scripts, so the player response inlined in the page is pruned too.
    runAt: "start",
    start(ctx) {
      // The player-data layer is part of every profile: the bundled lists assume it and add to it.
      const playerData = installPruner();
      ctx.onCleanup(playerData);
      // performance.lightAdblock: keep network blocking, skip the page-wide cosmetic watcher.
      if (needsBlocklists(ctx.config) && ctx.config.cosmeticFilters !== "off" && ctx.core?.("performance").lightAdblock !== true) {
        applyCosmetics(ctx);
      }

      // The Premium reminder YTM shows once ads are skipped.
      const promo = ctx.sel("promo.mealbar");
      ctx.addStyle(hidePromoCss(promo));
      const onDismiss = () => ctx.log.info("dismissed a Premium reminder");
      ctx.waitFor("popup.container").then(
        (container) => ctx.onCleanup(dismissPromos(container, promo, ctx.sel("promo.dismiss"), onDismiss)),
        () => {}, // stopped before YTM's popups existed
      );

      if (ctx.config.skipAds) skipAds(ctx);
    },
  },
});

/** Per running host part: its current engine. */
const engines = new WeakMap<object, () => FiltersEngine | undefined>();
