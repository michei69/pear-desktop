import { definePlugin, type LikeStatus, type NowPlaying } from "@pear/sdk";
import { isPlaying } from "@pear/sdk/util";
import { nativeTheme, type ThumbarButton } from "electron";
import type { Icons } from "./images.ts";

export default definePlugin({
  id: "taskbar-mediacontrol",
  name: "Taskbar media controls",
  description: "Like, dislike and playback buttons in the window's taskbar thumbnail.",
  platforms: ["win32"],
  host: {
    async start(ctx) {
      let stopped = false;
      ctx.onCleanup(() => {
        stopped = true;
      });
      const { renderIcons } = await import("./images.ts");
      if (stopped) return;
      const { window } = ctx;
      let icons = renderIcons();
      // What the thumbar currently shows; Win32 wants the whole list rewritten,
      // so anything unchanged must not reach setThumbarButtons or it flickers.
      let shown: { playing: boolean; like: LikeStatus; icons: Icons } | undefined;

      const update = (state: NowPlaying = ctx.player.state) => {
        if (window.isDestroyed()) return;
        // Nothing to control until a track is loaded.
        if (!state.track) {
          if (!shown) return;
          shown = undefined;
          window.setThumbarButtons([]);
          return;
        }
        const playing = isPlaying(state);
        const like = state.like;
        if (shown && shown.icons === icons && shown.playing === playing && shown.like === like) return;
        shown = { playing, like, icons };

        const likeIcon = like === "like" ? icons.like : icons.likeHollow;
        const dislikeIcon = like === "dislike" ? icons.dislike : icons.dislikeHollow;
        const buttons: ThumbarButton[] = [
          {
            tooltip: ctx.t("plugins.taskbar-mediacontrol.dislike", "Dislike"),
            icon: dislikeIcon,
            // The page sets the rating (re-disliking clears it).
            click: () => ctx.player.control({ type: "undislike" }),
          },
          { tooltip: ctx.t("main.tray.previous", "Previous"), icon: icons.previous, click: () => ctx.player.control({ type: "previous" }) },
          {
            tooltip: playing ? ctx.t("plugins.taskbar-mediacontrol.pause", "Pause") : ctx.t("plugins.taskbar-mediacontrol.play", "Play"),
            icon: playing ? icons.pause : icons.play,
            click: () => ctx.player.control({ type: "toggle" }),
          },
          { tooltip: ctx.t("main.tray.next", "Next"), icon: icons.next, click: () => ctx.player.control({ type: "next" }) },
          {
            tooltip: ctx.t("plugins.taskbar-mediacontrol.like", "Like"),
            icon: likeIcon,
            click: () => ctx.player.control({ type: "unlike" }),
          },
        ];
        window.setThumbarButtons(buttons);
      };

      // One listener: `update` itself skips the unchanged renders (position
      // updates arrive every second; a rating change redraws the thumbs).
      ctx.player.on("change", (state) => update(state));
      const onTheme = () => {
        icons = renderIcons();
        shown = undefined;
        update();
      };
      ctx.listen(nativeTheme, "updated", onTheme);
      // Windows forgets the buttons when the window is hidden.
      ctx.listen(window, "show", () => {
        shown = undefined;
        update();
      });
      update();
      ctx.onCleanup(() => {
        if (!window.isDestroyed()) window.setThumbarButtons([]);
      });
    },
  },
});
