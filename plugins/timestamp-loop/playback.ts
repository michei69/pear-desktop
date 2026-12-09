import { SEEK_EPSILON, type LoopMode, type TrackMarkers } from "./types.ts";

export interface PlaybackControllerOptions {
  getMode(): LoopMode;
  getTrackId(): string;
  getMarkers(): TrackMarkers | undefined;
  isAdPlaying(): boolean;
  onSeekError(error: unknown): void;
}

/** Owns the live media-element listeners and A/B boundary enforcement. */
export class PlaybackController {
  #options: PlaybackControllerOptions;
  #video: HTMLVideoElement | null = null;
  #seekPending = false;
  #seekGuardTimer: number | undefined;

  constructor(options: PlaybackControllerOptions) {
    this.#options = options;
  }

  bind(video: HTMLVideoElement): void {
    if (this.#video === video) return;
    this.detach();
    this.#video = video;
    video.addEventListener("timeupdate", this.#onTimeUpdate);
    video.addEventListener("seeked", this.#onSeeked);
  }

  dispose(): void {
    this.detach();
  }

  #onSeeked = (): void => {
    this.#clearSeekGuard();
  };

  #onTimeUpdate = (): void => {
    const video = this.#video;
    const { getMode, getTrackId, getMarkers, isAdPlaying } = this.#options;
    const mode = getMode();
    if (!video || video.paused || video.seeking || this.#seekPending || isAdPlaying()) return;
    if (!getTrackId() || mode === "off") return;

    const markers = getMarkers();
    if (!markers || markers.end <= markers.start + SEEK_EPSILON) return;
    if (video.currentTime + 0.02 < markers.end) return;

    if (mode === "stop") {
      video.pause();
      if (video.currentTime > markers.end + SEEK_EPSILON) this.#seekTo(markers.end);
      return;
    }

    this.#seekTo(markers.start);
  };

  #seekTo(target: number): void {
    const video = this.#video;
    if (!video) return;

    this.#seekPending = true;
    try {
      video.currentTime = target;
    } catch (error) {
      this.#clearSeekGuard();
      this.#options.onSeekError(error);
      return;
    }

    this.#clearSeekGuardTimer();
    this.#seekGuardTimer = window.setTimeout(() => {
      this.#seekPending = false;
      this.#seekGuardTimer = undefined;
    }, 2000);
  }

  #clearSeekGuard(): void {
    this.#seekPending = false;
    this.#clearSeekGuardTimer();
  }

  #clearSeekGuardTimer(): void {
    if (this.#seekGuardTimer === undefined) return;
    window.clearTimeout(this.#seekGuardTimer);
    this.#seekGuardTimer = undefined;
  }

  detach(): void {
    if (this.#video) {
      this.#video.removeEventListener("timeupdate", this.#onTimeUpdate);
      this.#video.removeEventListener("seeked", this.#onSeeked);
      this.#video = null;
    }
    this.#clearSeekGuard();
  }
}
