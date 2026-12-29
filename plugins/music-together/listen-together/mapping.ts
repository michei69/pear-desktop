// Bridges the existing Music Together event model (PeerJS, VideoData queues)
// with the Listen Together protocol's tracks and playback actions, so one host
// can drive both transports from the same queue and player state.

import type { TrackInfo } from "./protocol.ts";
import type { VideoData } from "../types.ts";

/** The fields the plugin reads from the player's current track. */
export interface CurrentTrack {
  videoId: string;
  title: string;
  artist: string;
  durationSeconds: number;
  thumbnail?: string;
  album?: string;
}

/** The player track as the room wants it (duration in milliseconds). */
export function trackInfo(track: CurrentTrack): TrackInfo {
  return {
    id: track.videoId,
    title: track.title,
    artist: track.artist,
    duration: Math.max(0, Math.round(track.durationSeconds * 1000)),
    ...(track.album ? { album: track.album } : {}),
    ...(track.thumbnail ? { thumbnail: track.thumbnail } : {}),
  };
}

/** The room's tracks as the plugin's queue entries, in order. */
export function roomQueue(tracks: readonly TrackInfo[]): VideoData[] {
  return tracks.map((track) => ({ videoId: track.id, ownerId: track.suggestedBy ?? "host" }));
}

/**
 * The rows after the current one: the room's queue is the upcoming queue, not
 * the whole list (the current track travels in `change_track`).
 */
export function upcomingTracks(tracks: readonly CurrentTrack[], currentVideoId: string | undefined, currentIndex = -1): TrackInfo[] {
  const selected =
    currentIndex >= 0 && currentIndex < tracks.length && (!currentVideoId || tracks[currentIndex]?.videoId === currentVideoId);
  const index = selected ? currentIndex : currentVideoId ? tracks.findIndex((track) => track.videoId === currentVideoId) : -1;
  return tracks.slice(index + 1).map(trackInfo);
}

/** metroserver's queue limits; the same estimate Metrolist uses before publishing. */
const MAX_PUBLISHED_QUEUE_TRACKS = 1_000;
const MAX_PUBLISHED_QUEUE_BYTES = 200 * 1024;
const encoder = new TextEncoder();

/**
 * Keeps a published queue inside the server's limits. Tracks past the limit
 * stay in the host's local queue; the server rejects (or truncates) them.
 */
export function publishableQueue(tracks: readonly TrackInfo[]): TrackInfo[] {
  let bytes = 0;
  const kept: TrackInfo[] = [];
  for (const track of tracks.slice(0, MAX_PUBLISHED_QUEUE_TRACKS)) {
    bytes +=
      32 +
      [track.id, track.title, track.artist, track.album, track.thumbnail, track.suggestedBy].reduce(
        (sum, value) => sum + (value ? encoder.encode(value).length : 0),
        0,
      );
    if (bytes > MAX_PUBLISHED_QUEUE_BYTES) break;
    kept.push(track);
  }
  return kept;
}

/** Host -> room: a full queue replacement, including an empty one. */
export function queueAction(tracks: readonly TrackInfo[], trackId?: string, queueTitle?: string) {
  return {
    action: "sync_queue",
    ...(trackId ? { trackId } : {}),
    queue: [...tracks],
    ...(queueTitle ? { queueTitle } : {}),
  };
}

/** Host -> room: the current track, timeline and upcoming queue. */
export function playbackAction(
  track: TrackInfo,
  positionMs: number,
  revision: number,
  queue?: readonly TrackInfo[],
  capturedAtServerTime?: number,
) {
  return {
    action: "change_track",
    trackId: track.id,
    trackInfo: track,
    position: Math.max(0, Math.round(positionMs)),
    revision,
    ...(queue ? { queue: [...queue], replaceQueue: true } : {}),
    ...(capturedAtServerTime !== undefined ? { capturedAtServerTime } : {}),
  };
}
