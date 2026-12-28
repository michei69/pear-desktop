// Discord Rich Presence. Connects to the local Discord client over IPC and
// quietly keeps retrying (with backoff) while Discord isn't running.

import { definePlugin } from "@pear/sdk";
import type { Presence } from "./presence.ts";
import { schema } from "./schema.ts";

/** The running instance, for the settings actions. */
const presences = new WeakMap<object, Presence>();

export default definePlugin({
  id: "discord",
  name: "Discord Rich Presence",
  description: "Show your friends what you're listening to in your Discord status.",
  config: schema,
  // The actions, exposed as settings buttons and flat menu items.
  actions: {
    connect: { label: "Connect", description: "Connect to Discord now instead of waiting for the next retry." },
    clearActivity: { label: "Clear activity", description: "Remove the activity until the next track or until playback resumes." },
  },
  host: {
    async start(ctx) {
      let stopped = false;
      let presence: Presence | undefined;
      ctx.onCleanup(() => {
        stopped = true;
        presences.delete(ctx);
        presence?.stop();
      });
      const { Presence: PresenceClass } = await import("./presence.ts");
      if (stopped) return;
      presence = new PresenceClass(ctx);
      presences.set(ctx, presence);
      // Flat items for the two actions; the switches stay in the settings card.
      ctx.addMenuItem({
        label: ctx.t("plugins.discord.actions.connect.label", "Connect"),
        click: () => presence?.connectNow(),
      });
      ctx.addMenuItem({
        label: ctx.t("plugins.discord.menu.clear-activity", "Clear activity"),
        click: () => presence?.clear(),
      });
      // Options are read when the activity is built; no need to reconnect.
      ctx.onConfigChange(() => presence?.refresh());
    },
    commands: {
      connect() {
        presences.get(this)?.connectNow();
      },
      clearActivity() {
        presences.get(this)?.clear();
      },
    },
  },
});
