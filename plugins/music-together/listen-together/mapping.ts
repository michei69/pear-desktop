// Bridges the existing Music Together event model (PeerJS, VideoData queues)
// with the Listen Together protocol's tracks and playback actions, so one host
// can drive both transports from the same queue and player state.

import type { TrackInfo } from "./protocol.ts";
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

/** Host -> room: a full queue replacement, including an empty one. */
export function queueAction(tracks: readonly TrackInfo[], queueTitle?: string) {
  return { action: "sync_queue", queue: [...tracks], replaceQueue: true, ...(queueTitle ? { queueTitle } : {}) };
}

/** Host -> room: the current track and timeline (guests seek/play from this). */
export function playbackAction(track: TrackInfo, positionMs: number, revision: number) {
  return { action: "change_track", trackInfo: track, position: Math.max(0, Math.round(positionMs)), revision };
}

/**
 * A guest's room action as the plugin's own event, which the host already
 * knows how to apply (SYNC_PROGRESS carries play/pause/seek and the index).
 * Returns null for actions the guest model cannot express yet.
 */
export function guestEvent(
  action: { action: string; trackId?: string; position?: number; volume?: number },
  indexOfTrack: (trackId: string | undefined) => number,
): ConnectionEventUnion | null {
  switch (action.action) {
    case "play":
      return { type: "SYNC_PROGRESS", payload: { state: 1 } };
    case "pause":
      return { type: "SYNC_PROGRESS", payload: { state: 2 } };
    case "seek":
      return { type: "SYNC_PROGRESS", payload: { progress: (action.position ?? 0) / 1000 } };
    case "change_track": {
      const index = indexOfTrack(action.trackId);
      return index >= 0 ? { type: "SET_INDEX", payload: { index } } : null;
    }
    default:
      return null;
  }
}

/** The host's plugin event as a room action, for guests on the metroserver. */
export function hostAction(event: ConnectionEventUnion, queue: readonly TrackInfo[]): { action: string; [key: string]: unknown } | null {
  switch (event.type) {
    case "SYNC_QUEUE":
      return queueAction(queue);
    case "SYNC_PROGRESS":
      return { action: "seek", position: Math.round((event.payload?.progress ?? 0) * 1000) };
    case "CLEAR_QUEUE":
      return queueAction([], undefined);
    default:
      return null;
  }
}
