// Bridges the existing Music Together event model (PeerJS, VideoData queues)
// with the Listen Together protocol's tracks and playback actions, so one host
// can drive both transports from the same queue and player state.

import type { PlaybackActionPayload, TrackInfo } from "./protocol.ts";
import type { ConnectionEventUnion, VideoData } from "../types.ts";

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

/** The queue as the plugin shows it, deduplicated by occurrence order (duplicates kept). */
export function queueTracks(tracks: readonly VideoData[], current: readonly CurrentTrack[]): TrackInfo[] {
  return tracks.flatMap((entry) => {
    const match = current.find((track) => track.videoId === entry.videoId);
    return match ? [trackInfo(match)] : [];
  });
}

/**
 * The rows after the current one: the room's queue is the upcoming queue, not
 * the whole list (the current track travels in `change_track`).
 */
export function upcomingTracks(tracks: readonly CurrentTrack[], currentVideoId: string | undefined): TrackInfo[] {
  const index = currentVideoId ? tracks.findIndex((track) => track.videoId === currentVideoId) : -1;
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
export function queueAction(tracks: readonly TrackInfo[], queueTitle?: string) {
  return { action: "sync_queue", queue: [...tracks], ...(queueTitle ? { queueTitle } : {}) };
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

/**
 * A guest's room action as the plugin's own event, which the host already
 * knows how to apply (SYNC_PROGRESS carries play/pause/seek and the index).
 * Returns null for actions the guest model cannot express yet.
 */
export function guestEvent(
  action: PlaybackActionPayload,
  indexOfTrack: (trackId: string | undefined) => number,
  currentIndex = -1,
): ConnectionEventUnion | null {
  switch (action.action) {
    case "play":
      return {
        type: "SYNC_PROGRESS",
        payload: { state: 1, ...(typeof action.position === "number" ? { progress: action.position / 1000 } : {}) },
      };
    case "pause":
      return {
        type: "SYNC_PROGRESS",
        payload: { state: 2, ...(typeof action.position === "number" ? { progress: action.position / 1000 } : {}) },
      };
    case "seek":
      return { type: "SYNC_PROGRESS", payload: { progress: (action.position ?? 0) / 1000 } };
    case "change_track": {
      const index = indexOfTrack(action.trackId);
      return index >= 0 ? { type: "SET_INDEX", payload: { index } } : null;
    }
    case "skip_next":
      return currentIndex >= 0 ? { type: "SET_INDEX", payload: { index: currentIndex + 1 } } : null;
    case "skip_prev":
      return currentIndex >= 0 ? { type: "SET_INDEX", payload: { index: Math.max(0, currentIndex - 1) } } : null;
    case "queue_add": {
      const videoList = roomQueue(action.queue ?? []);
      if (!videoList.length) return null;
      const index = action.insertNext && currentIndex >= 0 ? currentIndex + 1 : undefined;
      return { type: "ADD_SONGS", payload: { videoList, ...(index !== undefined ? { index } : {}) } };
    }
    case "queue_remove": {
      const index = indexOfTrack(action.trackId);
      return index >= 0 ? { type: "REMOVE_SONG", payload: { index } } : null;
    }
    case "queue_clear":
      return { type: "CLEAR_QUEUE", payload: null };
    default:
      return null;
  }
}

/** The host's plugin event as a room action, for guests on the metroserver. */
export function hostAction(event: ConnectionEventUnion, queue: readonly TrackInfo[]): PlaybackActionPayload | null {
  switch (event.type) {
    case "SYNC_QUEUE":
      return queueAction(queue);
    case "SYNC_PROGRESS":
      return { action: "seek", position: Math.round((event.payload?.progress ?? 0) * 1000) };
    case "CLEAR_QUEUE":
      return queueAction([]);
    default:
      return null;
  }
}
