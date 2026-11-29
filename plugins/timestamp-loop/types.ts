export type LoopMode = "off" | "loop" | "stop";
export interface TrackMarkers {
  start: number;
  end: number;
  /** Playback mode to restore automatically for this track. */
  mode?: LoopMode;
}

export type BookmarkMap = Record<string, TrackMarkers>;

export const DEFAULT_MARKERS: TrackMarkers = { start: 0, end: 0, mode: "loop" };
export const MAX_SAVED_TRACKS = 200;
export const SEEK_EPSILON = 0.05;
