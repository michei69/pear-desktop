// Decides when to send "now playing" and when a play counts as a scrobble:
// once the playback position (or, with the internal clock, the time actually
// spent playing) passes the configured share of the duration, capped at a
// maximum number of seconds. Last.fm's own rule is half the track or four
// minutes, whichever comes first.

import { livePosition, type NowPlaying, type Track } from "@pear/sdk";

export interface Play {
  track: Track;
  /** Date.now() when this play started (the scrobble timestamp). */
  startedAt: number;
}

export interface TrackerEvents {
  nowPlaying(play: Play): void;
  scrobble(play: Play): void;
}

const DEFAULT_PERCENT = 50;
const DEFAULT_MAX_SECONDS = 240;
// A jump from the end back to the start of the same track is a replay (repeat one).
const REPLAY_TAIL_S = 5;

/**
 * The position (seconds) past which a track is scrobbled, or null if it never is
 * (unknown duration). `percent` is the share of the track; `maxSeconds` caps it.
 */
export function scrobbleThreshold(durationSeconds: number, percent = DEFAULT_PERCENT, maxSeconds = DEFAULT_MAX_SECONDS) {
  if (!(durationSeconds > 0)) return null;
  return Math.min(Math.ceil((durationSeconds * percent) / 100), maxSeconds);
}

/** Read on every check, so a config change applies to the current play. */
export interface TrackerOptions {
  /** The share of the track that must play before it scrobbles. */
  percent?: () => number;
  /** The cap on that share, in seconds. */
  maxSeconds?: () => number;
  /** Count time spent playing instead of the position, so seeking does not count. */
  clock?: () => boolean;
}

interface Current extends Play {
  scrobbled: boolean;
  started: boolean;
  lastPosition: number;
  /** Time played so far, with the internal clock (ms). */
  listenedMs: number;
  /** When playback last started, while the internal clock runs. */
  playingSince: number | undefined;
}

/**
 * The last submitted video id. It lives outside the tracker so that disabling
 * and re-enabling the plugin on the same track does not submit the play again;
 * a different track (or a detected replay) releases it.
 */
export interface ScrobbleMemory {
  videoId: string | undefined;
}

export class ScrobbleTracker {
  #events: TrackerEvents;
  #memory: ScrobbleMemory;
  #percent: () => number;
  #maxSeconds: () => number;
  #clock: () => boolean;
  #current: Current | undefined;
  #playing = false;
  #ended = false;
  #last: NowPlaying | undefined;
  /** Whether any state was seen; a restarted tracker's first state may still be the idle mirror. */
  #seen = false;

  constructor(events: TrackerEvents, memory: ScrobbleMemory = { videoId: undefined }, options: TrackerOptions = {}) {
    this.#events = events;
    this.#memory = memory;
    this.#percent = options.percent ?? (() => DEFAULT_PERCENT);
    this.#maxSeconds = options.maxSeconds ?? (() => DEFAULT_MAX_SECONDS);
    this.#clock = options.clock ?? (() => false);
  }

  /** The current play's position (seconds), or 0 without one. */
  position(now = Date.now()) {
    if (!this.#current || !this.#last) return 0;
    return this.#last.ad ? this.#current.lastPosition : livePosition(this.#last, now);
  }

  /** Time (seconds) the current play has actually spent playing, or 0 without one. */
  listened(now = Date.now()) {
    const current = this.#current;
    if (!current) return 0;
    const running = current.playingSince === undefined ? 0 : Math.max(0, now - current.playingSince);
    return (current.listenedMs + running) / 1000;
  }

  /** Milliseconds until the current play reaches the threshold, or null if not playing towards it. */
  timeUntilScrobble(now = Date.now()) {
    const current = this.#current;
    if (!current || current.scrobbled || !this.#playing) return null;
    const threshold = this.#threshold(current.track);
    if (threshold === null) return null;
    return Math.max(0, (threshold - this.#elapsed(now)) * 1000);
  }

  update(state: NowPlaying, now = Date.now()) {
    const first = !this.#seen;
    this.#seen = true;
    this.#last = state;
    const current = this.#current;
    const track = state.track;
    if (!track) {
      // No play left to protect: a later play of the same track is a new listen.
      if (!first) this.#memory.videoId = undefined;
      this.#current = undefined;
      this.#playing = false;
      return;
    }

    const position = state.positionSeconds;
    const replay =
      !!current &&
      current.track.videoId === track.videoId &&
      current.started &&
      position < REPLAY_TAIL_S &&
      // Unknown lengths (0) have no end to come back from.
      (this.#ended || (track.durationSeconds > 0 && current.lastPosition >= track.durationSeconds - REPLAY_TAIL_S));
    const playing = state.status === "playing" && !state.ad;
    let play = current;
    if (!play || play.track.videoId !== track.videoId || replay) {
      play = { track, startedAt: now, scrobbled: false, started: false, lastPosition: position, listenedMs: 0, playingSince: undefined };
      this.#current = play;
    } else {
      play.track = track;
    }
    // The submitted latch suppresses only the same track; a new one (or a replay) releases it.
    if (replay || (current && current.track.videoId !== track.videoId)) this.#memory.videoId = undefined;
    if (!state.ad) play.lastPosition = position;
    if (state.status === "ended") this.#ended = true;
    else if (playing) this.#ended = false;

    const wasPlaying = this.#playing && current === play;
    // The internal clock runs only while the play does; a pause banks what it counted.
    if (wasPlaying && !playing) {
      play.listenedMs += now - (play.playingSince ?? now);
      play.playingSince = undefined;
    }
    this.#playing = playing;
    if (playing && !wasPlaying) {
      play.playingSince = now;
      if (!play.started) {
        play.started = true;
        // The clock's timestamp is when the track started playing here; the
        // position-based one is where in the track it actually was.
        play.startedAt = this.#clock() ? now : now - position * 1000;
      }
      this.#events.nowPlaying({ track: play.track, startedAt: play.startedAt });
    }
    this.#check(now);
  }

  /** Re-evaluates the threshold with the last state (for timers between updates). */
  tick(now = Date.now()) {
    if (this.#last) this.update(this.#last, now);
  }

  /** Seconds counted towards the threshold: the position, or the listening time. */
  #elapsed(now: number) {
    return this.#clock() ? this.listened(now) : this.position(now);
  }

  /** The threshold (seconds) for a track, or null when it can never scrobble. */
  #threshold(track: Track) {
    const max = this.#maxSeconds();
    if (track.durationSeconds > 0) return scrobbleThreshold(track.durationSeconds, this.#percent(), max);
    // Unknown length: only the clock can tell how long it has played.
    return this.#clock() && max > 0 ? max : null;
  }

  #check(now: number) {
    const current = this.#current;
    if (!current || current.scrobbled || !this.#playing) return;
    if (this.#memory.videoId === current.track.videoId) {
      // Submitted before a stop/start of the plugin: this play must not go out twice.
      current.scrobbled = true;
      return;
    }
    const threshold = this.#threshold(current.track);
    if (threshold === null || this.#elapsed(now) < threshold) return;
    current.scrobbled = true;
    this.#memory.videoId = current.track.videoId;
    this.#events.scrobble({ track: current.track, startedAt: current.startedAt });
  }
}
