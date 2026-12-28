import { definePlugin, type NowPlaying, type PlayerAction } from "@pear/sdk";
import { pearIconBitmap, ytmIconBitmap } from "@pear/sdk/icon";
import { isPlaying } from "@pear/sdk/util";
import { nativeImage, type NativeImage, TouchBar } from "electron";
import { artworkImage } from "@pear/sdk/artwork";

const ARTWORK_HEIGHT = 23;
/** The app icon's bitmap size, shown while there is no artwork. */
const FALLBACK_SIZE = 64;

export default definePlugin({
  id: "touchbar",
  name: "Touch Bar",
  description: "The current track and playback controls on the MacBook Touch Bar.",
  platforms: ["darwin"],
  host: {
    start(ctx) {
      const { TouchBarButton, TouchBarLabel, TouchBarSpacer, TouchBarSegmentedControl, TouchBarScrubber } = TouchBar;
      const makeFallback = () =>
        nativeImage
          .createFromBitmap(ctx.core("appearance").useYtmIcons ? ytmIconBitmap(FALLBACK_SIZE) : pearIconBitmap(FALLBACK_SIZE), {
            width: FALLBACK_SIZE,
            height: FALLBACK_SIZE,
          })
          .resize({ height: ARTWORK_HEIGHT });
      let fallbackIcon = makeFallback();

      const title = new TouchBarLabel({ label: "" });
      const artwork: { icon?: NativeImage } = { icon: fallbackIcon };
      const playPause = new TouchBarButton({ label: "▶️" });
      const actions: PlayerAction[] = [
        { type: "previous" },
        { type: "toggle" },
        { type: "next" },
        { type: "undislike" },
        { type: "unlike" },
      ];
      const controls = new TouchBarSegmentedControl({
        mode: "buttons",
        segments: [
          new TouchBarButton({ label: "⏮" }),
          playPause,
          new TouchBarButton({ label: "⏭" }),
          new TouchBarButton({ label: "👎" }),
          new TouchBarButton({ label: "👍" }),
        ],
        change: (index) => {
          const action = actions[index];
          if (action) ctx.player.control(action);
        },
      });
      const touchBar = new TouchBar({
        items: [new TouchBarScrubber({ items: [artwork, title], continuous: false }), new TouchBarSpacer({ size: "flexible" }), controls],
      });

      let stopped = false;
      let artworkUrl: string | undefined;
      const loadArtwork = async (url: string | undefined) => {
        artworkUrl = url;
        let icon = fallbackIcon;
        if (url) {
          try {
            const image = await artworkImage(url);
            if (!image.isEmpty()) icon = image.resize({ height: ARTWORK_HEIGHT });
          } catch (error) {
            ctx.log.warn("couldn't load artwork", error);
          }
        }
        // A newer track may have arrived meanwhile.
        if (stopped || url !== artworkUrl || ctx.window.isDestroyed()) return;
        artwork.icon = icon;
        ctx.window.setTouchBar(touchBar);
      };

      /** What the bar shows; position-only changes must not rewrite native labels. */
      const shown = (state: NowPlaying) =>
        [state.track?.title, state.track?.artist, state.track?.artworkUrl, isPlaying(state)].join("\u0000");

      const update = (state: NowPlaying, previous?: NowPlaying) => {
        if (previous && shown(state) === shown(previous)) return;
        title.label = state.track ? `${state.track.title} — ${state.track.artist}` : "";
        playPause.label = isPlaying(state) ? "⏸" : "▶️";
        if (state.track?.artworkUrl !== previous?.track?.artworkUrl) void loadArtwork(state.track?.artworkUrl);
      };
      update(ctx.player.state);
      ctx.player.on("change", update);
      ctx.onCoreChange("appearance", () => {
        fallbackIcon = makeFallback();
        if (!artworkUrl) {
          artwork.icon = fallbackIcon;
          if (!ctx.window.isDestroyed()) ctx.window.setTouchBar(touchBar);
        } else {
          void loadArtwork(artworkUrl);
        }
      });
      ctx.window.setTouchBar(touchBar);
      ctx.onCleanup(() => {
        stopped = true;
        if (!ctx.window.isDestroyed()) ctx.window.setTouchBar(null);
      });
    },
  },
});
