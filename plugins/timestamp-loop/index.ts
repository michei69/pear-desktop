import { config, definePlugin } from "@pear/sdk";
import { picker } from "@pear/sdk/dom";
import { markersForTrack, parseBookmarks, pruneBookmarks } from "./storage.ts";
import { createPanel, POPOVER_CSS } from "./panel.ts";
import { PlaybackController } from "./playback.ts";
import { formatTime, parseTime } from "./time.ts";
import { SEEK_EPSILON, type LoopMode, type TrackMarkers } from "./types.ts";

export default definePlugin({
  id: "timestamp-loop",
  name: "Timestamp Loop",
  description: "Edit per-track A/B timestamps and loop or pause at the selected endpoint.",
  config: {
    autoEnableSavedLoops: config.bool(true, {
      label: "Automatically enable saved loops",
      description: "Enable a track's saved playback range when that track starts playing.",
    }),
    bookmarks: config.string("{}", { label: "Saved track timestamps", hidden: true }),
  },
  page: {
    async start(ctx) {
      let bookmarks = parseBookmarks(ctx.config.bookmarks);
      let autoEnableSavedLoops = ctx.config.autoEnableSavedLoops;
      let currentVideoId = ctx.player.state.track?.videoId ?? "";
      let activeMode: LoopMode = "off";
      let video: HTMLVideoElement | null = null;

      const { button, popover, close } = picker(ctx, {
        name: "timestamp-loop",
        label: "A–B Timestamp Loop (inactive)",
        heading: "A–B Timestamp Loop",
        width: 324,
        position: "top",
      });
      button.textContent = "A↔B";
      button.classList.add("pear-timestamp-loop-button");
      button.setAttribute("aria-pressed", "false");
      popover.classList.add("pear-timestamp-loop-popover");
      popover.setAttribute("role", "dialog");
      popover.setAttribute("aria-label", "A–B Timestamp Loop settings");
      ctx.addStyle(POPOVER_CSS);

      const panel = createPanel(popover);
      const { status, start, end, save, loop, pause, disable, clear, close: closeButton } = panel;
      const playback = new PlaybackController({
        getMode: () => activeMode,
        getTrackId: () => currentVideoId,
        getMarkers: () => bookmarks[currentVideoId],
        isAdPlaying: () => ctx.player.state.ad,
        onSeekError: (error) => ctx.log.warn("Could not seek to the loop start", error),
      });

      const currentPosition = (): number => {
        const position = video?.currentTime ?? ctx.player.api?.getCurrentTime() ?? ctx.player.state.positionSeconds;
        return Number.isFinite(position) ? Math.max(0, position) : 0;
      };

      const currentMarkers = (): TrackMarkers => markersForTrack(bookmarks, currentVideoId);
      const hasValidRange = (markers: TrackMarkers | undefined): markers is TrackMarkers =>
        !!markers &&
        Number.isFinite(markers.start) &&
        Number.isFinite(markers.end) &&
        markers.start >= 0 &&
        markers.end > markers.start + SEEK_EPSILON;

      const restoreSavedMode = () => {
        const markers = currentVideoId ? bookmarks[currentVideoId] : undefined;
        activeMode = autoEnableSavedLoops && hasValidRange(markers) ? (markers.mode ?? "loop") : "off";
        updateButtonAndStatus();
      };

      const persist = () => {
        bookmarks = pruneBookmarks(bookmarks);
        ctx.setConfig({ bookmarks: JSON.stringify(bookmarks) });
      };

      const updateFieldValues = () => {
        const markers = currentMarkers();
        start.input.value = formatTime(markers.start);
        end.input.value = markers.end > 0 ? formatTime(markers.end) : "";
      };

      const updateButtonAndStatus = () => {
        const markers = currentMarkers();
        const range = `${formatTime(markers.start)} → ${formatTime(markers.end)}`;
        const active = activeMode !== "off";
        button.setAttribute("aria-pressed", String(active));

        if (activeMode === "loop") {
          status.textContent = `ACTIVE · Looping ${range}. Playback jumps back to A when it reaches B.`;
          status.dataset.active = "true";
          button.title = `A–B loop active · ${range}`;
          button.setAttribute("aria-label", `A–B Timestamp Loop active, ${range}`);
        } else if (activeMode === "stop") {
          status.textContent = `ACTIVE · Playback will pause at ${formatTime(markers.end)}.`;
          status.dataset.active = "true";
          button.title = `Pause at B active · ${formatTime(markers.end)}`;
          button.setAttribute("aria-label", `Timestamp pause active at ${formatTime(markers.end)}`);
        } else {
          status.textContent = currentVideoId
            ? `INACTIVE · Saved range ${range}. Playback is not being changed.`
            : "INACTIVE · Play a song to configure its timestamps.";
          status.dataset.active = "false";
          button.title = "A–B Timestamp Loop (inactive)";
          button.setAttribute("aria-label", "A–B Timestamp Loop (inactive)");
        }

        loop.setAttribute("aria-pressed", String(activeMode === "loop"));
        pause.setAttribute("aria-pressed", String(activeMode === "stop"));
        disable.setAttribute("aria-pressed", String(activeMode === "off"));
      };

      const saveRangeFromInputs = (mode: "loop" | "stop" = "loop"): TrackMarkers | null => {
        if (!currentVideoId) {
          ctx.toast("Play a track before saving timestamps.");
          return null;
        }

        const rangeStart = parseTime(start.input.value);
        const rangeEnd = parseTime(end.input.value);
        if (rangeStart === null || rangeEnd === null) {
          ctx.toast("Enter valid start and end times, such as 00:00 and 01:50.");
          return null;
        }
        if (rangeEnd <= rangeStart + SEEK_EPSILON) {
          ctx.toast("The end timestamp (B) must be after the start timestamp (A).");
          return null;
        }

        const duration = video?.duration;
        if (typeof duration === "number" && Number.isFinite(duration) && duration > 0 && rangeEnd > duration + SEEK_EPSILON) {
          ctx.toast(`The end timestamp exceeds this track's duration (${formatTime(duration)}).`);
          return null;
        }

        const markers = { start: rangeStart, end: rangeEnd, mode };
        delete bookmarks[currentVideoId];
        bookmarks[currentVideoId] = markers;
        persist();
        updateButtonAndStatus();
        return markers;
      };

      const setNowValue = (input: HTMLInputElement) => {
        if (!currentVideoId) {
          ctx.toast("Play a track before using Now.");
          return;
        }
        input.value = formatTime(currentPosition());
        input.focus();
      };

      const setActiveMode = (mode: LoopMode, markers?: TrackMarkers) => {
        if (mode !== "off") {
          const range = markers ?? currentMarkers();
          if (!currentVideoId) {
            ctx.toast("Play a track before enabling timestamp playback.");
            return;
          }
          if (range.end <= range.start + SEEK_EPSILON) {
            ctx.toast("Set an end timestamp (B) after the start timestamp (A) first.");
            return;
          }
          const duration = video?.duration;
          if (typeof duration === "number" && Number.isFinite(duration) && duration > 0 && range.end > duration + SEEK_EPSILON) {
            ctx.toast(`The end timestamp exceeds this track's duration (${formatTime(duration)}).`);
            return;
          }
        }

        activeMode = mode;
        if (mode === "off" && currentVideoId) {
          const saved = bookmarks[currentVideoId];
          if (saved && saved.mode !== "off") {
            bookmarks[currentVideoId] = { ...saved, mode: "off" };
            persist();
          }
        }
        updateButtonAndStatus();
        if (mode === "loop") {
          const range = markers ?? currentMarkers();
          ctx.toast(`A–B loop enabled: ${formatTime(range.start)} → ${formatTime(range.end)}.`);
        } else if (mode === "stop") {
          const range = markers ?? currentMarkers();
          ctx.toast(`Playback will pause at ${formatTime(range.end)}.`);
        } else {
          ctx.toast("Timestamp playback disabled.");
        }
      };

      const clearCurrentMarkers = () => {
        if (!currentVideoId) {
          ctx.toast("No track is loaded.");
          return;
        }
        activeMode = "off";
        delete bookmarks[currentVideoId];
        persist();
        updateFieldValues();
        updateButtonAndStatus();
        ctx.toast("Saved timestamps cleared for this track.");
      };

      const bindVideo = (nextVideo: HTMLVideoElement) => {
        video = nextVideo;
        playback.bind(nextVideo);
      };

      ctx.listen(closeButton, "click", () => close());
      ctx.listen(start.now, "click", () => setNowValue(start.input));
      ctx.listen(end.now, "click", () => setNowValue(end.input));
      for (const input of [start.input, end.input]) {
        ctx.listen(input, "keydown", (event: KeyboardEvent) => event.stopPropagation());
      }

      ctx.listen(save, "click", () => {
        const markers = saveRangeFromInputs("loop");
        if (!markers) return;
        activeMode = autoEnableSavedLoops ? "loop" : "off";
        updateButtonAndStatus();
        ctx.toast(
          autoEnableSavedLoops
            ? `Saved and enabled A–B loop: ${formatTime(markers.start)} → ${formatTime(markers.end)}.`
            : `Saved A–B range: ${formatTime(markers.start)} → ${formatTime(markers.end)}.`,
        );
      });
      ctx.listen(loop, "click", () => {
        const markers = saveRangeFromInputs("loop");
        if (markers) setActiveMode("loop", markers);
      });
      ctx.listen(pause, "click", () => {
        const markers = saveRangeFromInputs("stop");
        if (markers) setActiveMode("stop", markers);
      });
      ctx.listen(disable, "click", () => setActiveMode("off"));
      ctx.listen(clear, "click", clearCurrentMarkers);

      ctx.listen(popover, "toggle", () => {
        if (popover.matches(":popover-open")) updateFieldValues();
      });
      ctx.listen(popover, "keydown", (event: KeyboardEvent) => {
        if (event.key === "Escape") close();
      });

      const initialVideo = ctx.player.video() ?? (await ctx.player.videoReady());
      if (ctx.signal.aborted) return;
      currentVideoId = ctx.player.state.track?.videoId ?? currentVideoId;

      const unsubscribeVideoChange = ctx.player.on("videoChange", bindVideo);
      const unsubscribeTrackLoading = ctx.player.on("trackLoading", (videoId) => {
        currentVideoId = videoId;
        activeMode = "off";
        close();
        updateFieldValues();
        updateButtonAndStatus();
      });
      const unsubscribeTrackChange = ctx.player.on("trackChange", (track) => {
        currentVideoId = track.videoId;
        close();
        updateFieldValues();
        restoreSavedMode();
      });
      bindVideo(ctx.player.video() ?? initialVideo);

      ctx.onConfigChange((nextConfig) => {
        autoEnableSavedLoops = nextConfig.autoEnableSavedLoops;
        bookmarks = parseBookmarks(nextConfig.bookmarks);
        if (!popover.matches(":popover-open")) updateFieldValues();
        restoreSavedMode();
      });

      updateFieldValues();
      restoreSavedMode();
      ctx.mount(button, "player_bar.right_controls_buttons", "prepend");

      ctx.onCleanup(() => {
        playback.dispose();
        video = null;
        unsubscribeVideoChange();
        unsubscribeTrackLoading();
        unsubscribeTrackChange();
      });
    },
  },
});
