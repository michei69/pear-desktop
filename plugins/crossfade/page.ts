// The crossfade's wiring: when to hand the track over to its own audio, click to
// the next one, and fade it in. Without a second stream the track plays to its
// end: the next one fades in when the player starts it, and the plugin never jumps
// early to cover a missing tail.

import { listenAll } from "@pear/sdk/dom";
import { type PoTokenRequest, poTokens } from "@pear/sdk/potoken";
import { createFader } from "./fade.ts";
import type { Ctx } from "./schema.ts";
import { HANDOVER_SECONDS, secondStream } from "./stream.ts";

// Tracks shorter than this play untouched.
const MIN_TRACK_SECONDS = 30;
/** How long an auto-transition may stay armed without a navigation: the
 * next-track control may do nothing (no next button, end of queue), and the
 * flag must not turn the user's next manual skip into a crossfade. */
const AUTO_TRANSITION_TIMEOUT_MS = 5000;
/** Short ramp back to full level after a next-track click that didn't navigate. */
const RESTORE_SECONDS = 0.05;
/** A retry this close to the real end would race the player's own transition. */
const LATE_HANDOVER_MARGIN_SECONDS = 0.3;

interface FadeIn {
  startedAt: number;
  /** Seconds that ran before a pause. */
  elapsed: number;
  duration: number;
  paused: boolean;
}

export async function startCrossfade(ctx: Ctx) {
  // The host's InnerTube session asks the page for PO tokens: BotGuard needs a
  // real DOM, so it mints here, as it does for the downloader.
  const tokens = poTokens();
  ctx.host.handle("poToken", (request) => tokens.answer(request as PoTokenRequest));
  ctx.onCleanup(() => tokens.dispose());

  const graph = await ctx.audio();
  const { context } = graph;
  // YTM may replace the <video> on a seek; always work on the live element.
  let video = graph.video;
  const fader = createFader(ctx, graph);
  const stream = secondStream(ctx, graph);

  /** The next track was already asked for; `timeupdate` must not ask again. */
  let skipped = false;
  /** The incoming track has loaded but has not started, so its fade waits for `playing`. */
  let pendingFadeIn = false;
  /** The next track is loading because this track handed over, not because the user skipped. */
  let autoTransition = false;
  /** Clears `autoTransition` if no navigation consumes it in time. */
  let autoTransitionTimer: ReturnType<typeof setTimeout> | undefined;
  /** A fade-in of the incoming track, so a pause can freeze and resume it. */
  let fadingIn: FadeIn | null = null;
  /** Context time the handover splice of the outgoing track runs until. */
  let handoverUntil = 0;
  /** The handover was already tried at this end, so later attempts keep clear of the player's own. */
  let handoverTried = false;

  /** Seconds of a fade-in that have run, including the part before a pause. */
  const fadeInElapsed = (fade: FadeIn) =>
    Math.min(fade.duration, fade.elapsed + (fade.paused ? 0 : Math.max(0, context.currentTime - fade.startedAt)));
  /** Forgets a fade-in that has run its length. */
  const pruneFadeIn = () => {
    if (fadingIn && fadeInElapsed(fadingIn) >= fadingIn.duration) fadingIn = null;
  };

  const fadeWindow = () => {
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration < MIN_TRACK_SECONDS || ctx.player.state.ad) return;
    const end = Math.max(0, duration - ctx.config.secondsBeforeEnd);
    const length = Math.min(ctx.config.fadeOutDuration / 1000, end);
    return { start: end - length, end, length };
  };

  const startFadeIn = () => {
    if (roomActive()) {
      fader.hold(1);
      return;
    }
    pendingFadeIn = false;
    const duration = ctx.config.fadeInDuration / 1000 / video.playbackRate;
    if (duration <= 0) {
      fadingIn = null;
      fader.hold(1);
      return;
    }
    // Not before the outgoing track's splice has finished: the ramp down of the
    // video's audio is part of that handover.
    const start = Math.max(context.currentTime, handoverUntil);
    fadingIn = { startedAt: start, elapsed: 0, duration, paused: false };
    fader.ramp(0, 1, duration, start);
  };

  // Pauses freeze the fade at the level it had reached; a rate change or a seek
  // resumes it from there, over what is left of its length.
  const freezeFadeIn = () => {
    if (!fadingIn || fadingIn.paused) return;
    fadingIn.elapsed = fadeInElapsed(fadingIn);
    fadingIn.paused = true;
    fader.freeze();
  };

  const resumeFadeIn = () => {
    if (!fadingIn) return;
    const elapsed = fadeInElapsed(fadingIn);
    const remaining = Math.max(0, fadingIn.duration - elapsed);
    if (remaining <= 0) {
      fadingIn = null;
      fader.hold(1);
      return;
    }
    fadingIn.elapsed = elapsed;
    fadingIn.startedAt = context.currentTime;
    fadingIn.paused = false;
    fader.ramp(elapsed / fadingIn.duration, 1, remaining);
  };

  /**
   * Releases an armed auto-transition. Only a navigation to another track
   * consumes it, so every other way out has to clear it: a teardown, or the
   * click that never navigated.
   */
  const clearAutoTransition = () => {
    autoTransition = false;
    if (autoTransitionTimer !== undefined) {
      ctx.clearTimeout(autoTransitionTimer);
      autoTransitionTimer = undefined;
    }
  };

  /** A Music Together session (host or guest) owns the timeline: no fades or skips. */
  const roomActive = () => typeof document !== "undefined" && document.documentElement?.hasAttribute?.("data-pear-music-together") === true;
  const suspendForRoom = () => {
    clearAutoTransition();
    stream.cancelTransition();
    fader.hold(1);
    pendingFadeIn = false;
    fadingIn = null;
    handoverUntil = 0;
    skipped = false;
    handoverTried = false;
  };

  /**
   * The armed transition never navigated (last item of a queue, no next
   * button): give the still-playing track its audio back. `skipped` stays set,
   * so the same track does not ask for a next one again; a real navigation
   * resets it.
   */
  const restoreAfterFailedTransition = () => {
    ctx.log.info(`the next track never arrived; taking ${ctx.player.state.track?.videoId} back`);
    stream.cancelTransition();
    fader.splice(1, RESTORE_SECONDS);
    handoverUntil = 0;
    pendingFadeIn = false;
    fadingIn = null;
    clearAutoTransition();
  };

  const skip = () => {
    if (roomActive()) return;
    if (!handoverTried) {
      ctx.log.info(
        `handover point of ${ctx.player.state.track?.videoId}: ${video.currentTime.toFixed(1)}s of ${video.duration.toFixed(1)}s`,
      );
    }
    handoverTried = true;
    if (ctx.player.state.repeat === "one") {
      skipped = true;
      // The same track starts over: there is no next track to overlap, so only
      // the fade-in runs (the silent copy follows the seek).
      ctx.player.control({ type: "seek", seconds: 0 });
      startFadeIn();
      return;
    }
    // The track's own audio is already running silently with the video, so the
    // handover is a splice: both copies play for a moment while the audio moves
    // from the video into the stream. The stream then fades its tail out under
    // the next track. Without a stream to take over, the track keeps playing to
    // its own end; the plugin does not jump early and cut it off.
    if (!stream.handover(ctx.config.fadeOutDuration / 1000)) return;
    skipped = true;
    fader.splice(0, HANDOVER_SECONDS);
    handoverUntil = context.currentTime + HANDOVER_SECONDS;
    // Bounded: a click that does not navigate (no next button, end of queue)
    // must not stay armed for the next track, and must not leave this one silent.
    clearAutoTransition();
    autoTransition = true;
    autoTransitionTimer = ctx.setTimeout(restoreAfterFailedTransition, AUTO_TRANSITION_TIMEOUT_MS);
    pendingFadeIn = true;
    fadingIn = null;
    ctx.log.info(`asking the player for the next track after ${ctx.player.state.track?.videoId}`);
    ctx.player.control({ type: "next" });
  };

  const onTime = () => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    const fade = fadeWindow();
    if (!fade || video.paused) return;
    // A URL source's tail is only worth streaming once the track is near its end.
    stream.preload();
    pruneFadeIn();
    const position = video.currentTime;
    if (position < fade.end || skipped) return;
    // The tail may still be warming up when the handover point passes: keep
    // trying, and only skip once it can take the track over.
    if (handoverTried && video.duration - position <= LATE_HANDOVER_MARGIN_SECONDS) return;
    skip();
  };

  const resync = () => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    if (ctx.player.state.ad || pendingFadeIn) return;
    stream.preload();
    pruneFadeIn();
    if (video.paused) {
      freezeFadeIn();
      fader.freeze();
      return;
    }
    if (fadingIn) {
      resumeFadeIn();
      return;
    }
    // Seeked back before the handover point: its end gets a fresh attempt.
    const fade = fadeWindow();
    if (!fade || video.currentTime < fade.end) {
      skipped = false;
      handoverTried = false;
    }
  };

  ctx.player.on("trackLoading", (videoId) => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    // A manual skip, a previous, or a navigation interrupts an outgoing fade; the
    // automatic transition is the one that leaves its outgoing track playing. Its
    // splice has already taken the video down, so it must not be cut short here.
    if (!autoTransition) {
      stream.cancelTransition();
      fader.hold(0);
    } else {
      ctx.log.info(`the next track (${videoId}) is loading; the outgoing tail keeps playing`);
    }
    clearAutoTransition();
    skipped = false;
    handoverTried = false;
    pendingFadeIn = true;
    fadingIn = null;
    stream.prepare(videoId);
  });

  ctx.player.on("trackChange", (track) => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    // A navigation that arrives without `trackLoading` consumes the latch too;
    // otherwise its timeout would restore over the incoming track's fade-in.
    clearAutoTransition();
    stream.prepare(track.videoId);
  });
  const initialTrack = ctx.player.state.track;
  if (initialTrack) stream.prepare(initialTrack.videoId);

  const onVideoPlaying = () => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    if (pendingFadeIn && !ctx.player.state.ad) startFadeIn();
    else resync();
  };
  let unbindVideo: (() => void) | undefined;
  const bindVideo = (next: HTMLVideoElement) => {
    unbindVideo?.();
    video = next;
    stream.rebind(next);
    unbindVideo = listenAll(video, {
      playing: onVideoPlaying,
      timeupdate: onTime,
      pause: resync,
      seeked: resync,
      ratechange: resync,
    });
    if (!video.paused) resync();
  };
  bindVideo(video);
  ctx.player.on("videoChange", bindVideo);
  ctx.onCleanup(() => unbindVideo?.());

  ctx.player.on("adChange", (ad) => {
    if (roomActive()) {
      suspendForRoom();
      return;
    }
    if (ad) {
      // Ads play at full volume and are not the track: the outgoing tail and the
      // silent copy stop, and the crossfade starts again after the ad.
      stream.cancelTransition();
      stream.pause();
      fader.hold(1);
      return;
    }
    if (pendingFadeIn && !video.paused) startFadeIn();
    else if (pendingFadeIn) fader.hold(0);
    else {
      stream.follow();
      resync();
    }
  });

  // Every option is read when used; re-schedule a fade in progress.
  ctx.onConfigChange(resync);
  ctx.onCleanup(() => {
    clearAutoTransition();
    stream.release();
  });
}
