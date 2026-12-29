import type { VideoData } from "../types.ts";
import type { PlaybackActionPayload, TrackInfo } from "./protocol.ts";
import { roomQueue } from "./mapping.ts";

/** Revisioned relays carry the resulting queue, including an empty one. */
export function upcomingAfter(current: TrackInfo[], action: PlaybackActionPayload) {
  if (action.action === "queue_clear") return [];
  if (action.action === "sync_queue" || (action.revision ?? 0) > 0) return action.queue ?? [];
  if (action.action === "queue_remove") return current.filter((track) => track.id !== action.trackId);
  const added = action.trackInfo ? [action.trackInfo] : (action.queue ?? []);
  return action.insertNext ? [...added, ...current] : [...current, ...added];
}

function occurrences(ids: string[]) {
  const counts = new Map<string, number>();
  return ids.map((id) => {
    const count = counts.get(id) ?? 0;
    counts.set(id, count + 1);
    return `${count}:${id}`;
  });
}

/** Merge server edits into the host's queue without losing local edits, owners or unpublished rows. */
export function reconcileHostQueue(published: TrackInfo[], local: VideoData[], canonical: TrackInfo[]) {
  const before = new Set(occurrences(published.map((track) => track.id)));
  const here = occurrences(local.map((video) => video.videoId));
  const remote = occurrences(canonical.map((track) => track.id));
  const videos = roomQueue(canonical);
  const incoming = new Set(remote);
  const existing = new Map(here.map((key, index) => [key, local[index]!]));
  const retained = here.filter((key) => !before.has(key) || incoming.has(key));
  const shared = here.filter((key) => before.has(key));
  // Follow remote moves only if the host hasn't reordered the same rows.
  if ([...before].filter((key) => existing.has(key)).every((key, index) => key === shared[index])) {
    const reordered = remote.filter((key) => before.has(key) && existing.has(key));
    let cursor = 0;
    for (const [index, key] of retained.entries()) {
      if (before.has(key)) retained[index] = reordered[cursor++]!;
    }
  }
  // Anchor each run of new tracks to the next surviving row.
  const result: VideoData[] = [];
  const inserts = new Map<string, VideoData[]>();
  let pending: VideoData[] = [];
  for (const [index, key] of remote.entries()) {
    if (!before.has(key)) {
      if (index === 0) result.push(videos[index]!);
      else pending.push(videos[index]!);
    } else if (existing.has(key) && pending.length) {
      inserts.set(key, pending);
      pending = [];
    }
  }
  for (const key of retained) result.push(...(inserts.get(key) ?? []), existing.get(key)!);
  return result.concat(pending);
}
