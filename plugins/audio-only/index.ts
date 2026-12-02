import { definePlugin, type YTPlayerApi } from "@pear/sdk";
import { elementRestorer } from "@pear/sdk/dom";
import { largestThumbnailUrl } from "@pear/sdk/image";

const ATV = "ATV_PREFERRED";
const QUALITY = "tiny";

/** The quality methods YTM's player still has beyond the SDK's player interface. */
interface QualityApi extends YTPlayerApi {
  setPlaybackQuality?(quality: string): void;
  /** The quality the user picked in YTM's own menu; it survives our forced minimum. */
  getUserPlaybackQualityPreference?(): string;
}

export default definePlugin({
  id: "audio-only",
  name: "Audio only",
  description: "Plays music without its video, showing the cover art instead.",
  page: (ctx) => {
    const restorer = elementRestorer();

    /**
     * The cover art this plugin forced onto the shared image element, and what
     * was there before. Restored on stop only while the plugin's own URL is
     * still showing: a later track sets its own artwork, which must survive.
     */
    const forcedThumbnails = new Map<HTMLImageElement, { forced: string; original: string | null }>();

    const forceThumbnail = () => {
      const image = ctx.$<HTMLImageElement>("player.song_image_img");
      const thumbnails = ctx.player.api?.getPlayerResponse()?.videoDetails?.thumbnail?.thumbnails ?? [];
      // YTM leaves a data: placeholder in the cover-art slot for video tracks.
      if (!image || !image.src.startsWith("data:")) return;
      const url = largestThumbnailUrl(thumbnails);
      if (url === undefined) return;
      const saved = forcedThumbnails.get(image);
      if (saved) saved.forced = url;
      else {
        // Bounded: the player page is recreated on navigation, not on every track.
        if (forcedThumbnails.size > 20) {
          const oldest = forcedThumbnails.keys().next().value;
          if (oldest !== undefined) forcedThumbnails.delete(oldest);
        }
        forcedThumbnails.set(image, { forced: url, original: image.getAttribute("src") });
      }
      image.src = url;
    };

    /**
     * The user's playback-quality preference, read before the first forced
     * 'tiny' and put back on stop. Undefined until it can be read.
     */
    let savedQuality: string | undefined;

    // The lowest quality makes YTM take its audio-only path.
    const requestTinyQuality = () => {
      const api = ctx.player.api;
      if (!api) return;
      // Remember the preference before the first forced write, not the 'tiny' we
      // are about to force; the current quality is the fallback for players that
      // do not expose the preference.
      if (savedQuality === undefined) {
        try {
          const quality = (api as QualityApi).getUserPlaybackQualityPreference?.() || api.getPlaybackQuality();
          if (quality) savedQuality = quality;
        } catch {
          // The player cannot say yet; read it again on a later track.
        }
      }
      try {
        api.setPlaybackQualityRange(QUALITY);
        // YTM still exposes this older method, which the SDK's player interface omits.
        const qualityApi: QualityApi = api;
        qualityApi.setPlaybackQuality?.(QUALITY);
      } catch (error) {
        ctx.log.warn("could not request a smaller video quality", error);
      }
    };

    let lockedPlayer: HTMLElement | null = null;
    let lock: MutationObserver | undefined;
    let stopped = false;

    /** YTM writes the mode back after loading a track; keep it audio-only. */
    const lockPlaybackMode = (player: HTMLElement) => {
      if (player === lockedPlayer) return;
      lock?.disconnect();
      lockedPlayer = player;
      lock = new MutationObserver(() => {
        // video-toggle marks the player when its own switch asks for the video.
        // Re-asserting ATV then would make both observers flip the attribute
        // forever, so audio-only yields while that marker is present.
        if (
          lockedPlayer?.isConnected &&
          !lockedPlayer.hasAttribute("data-pear-show-video") &&
          lockedPlayer.getAttribute("playback-mode") !== ATV
        ) {
          lockedPlayer.setAttribute("playback-mode", ATV);
        }
      });
      lock.observe(player, { attributes: true, attributeFilter: ["playback-mode", "data-pear-show-video"] });
    };

    /** Puts the player page currently in the DOM into audio-only mode. */
    const apply = () => {
      if (stopped) return;
      const player = ctx.$("player.container");
      if (!player) return;
      // The video toggle's switch owns the mode (and the margin) while it asks for video.
      if (!player.hasAttribute("data-pear-show-video")) {
        restorer.style(player, "margin", "auto 0px");
        restorer.attribute(player, "playback-mode", ATV);
        restorer.style(ctx.$("player.song_video"), "display", "none");
        restorer.style(ctx.$("player.song_image"), "display", "block");
        restorer.style(ctx.$("player.video"), "display", "none");
        forceThumbnail();
      }
      lockPlaybackMode(player);
    };

    // The player page is re-created on navigation (not on every track), so this
    // only re-applies then; track loads are the player's own events below.
    // Watching the layout's direct children catches a replaced player-page slot;
    // a new <video> catches the player itself being rebuilt inside the same slot.
    const reapply = () => {
      if (ctx.$("player.container") !== lockedPlayer) apply();
    };
    ctx.observe("app.layout", { childList: true }, reapply);
    ctx.player.on("videoChange", reapply);
    void ctx.waitFor("player.container").then(apply, () => {});
    void ctx.player.ready().then(
      () => {
        apply();
        if (!ctx.$("player.container")?.hasAttribute("data-pear-show-video")) requestTinyQuality();
      },
      () => {},
    );

    ctx.player.on("trackChange", () => {
      apply();
      // Video mode is video-toggle's while its marker is set: lowering the quality
      // would leave the user with a tiny video they explicitly asked to see.
      if (!ctx.$("player.container")?.hasAttribute("data-pear-show-video")) requestTinyQuality();
      // The new track's video and artwork land a moment after the event.
      ctx.setTimeout(apply, 50);
    });

    ctx.onCleanup(() => {
      stopped = true;
      lock?.disconnect();
      // Only while the player is still on our forced minimum: a quality the user
      // picked meanwhile must survive the plugin.
      const api = ctx.player.api;
      if (savedQuality) {
        try {
          if (api?.getPlaybackQuality() === QUALITY) {
            api.setPlaybackQualityRange(savedQuality);
            (api as QualityApi).setPlaybackQuality?.(savedQuality);
          }
        } catch {
          // The player may be gone or refuse the quality now.
        }
        savedQuality = undefined;
      }
      for (const [image, { forced, original }] of forcedThumbnails) {
        // The last track's artwork is still ours: put back the placeholder (or the
        // cover art a previous plugin left), so the player goes back to video art.
        if (image.src !== forced) continue;
        if (original === null) image.removeAttribute("src");
        else image.setAttribute("src", original);
      }
      restorer.restore();
    });
  },
});
