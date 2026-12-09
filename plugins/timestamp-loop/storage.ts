import { DEFAULT_MARKERS, MAX_SAVED_TRACKS, type BookmarkMap, type TrackMarkers } from "./types.ts";

/** Read saved timestamps defensively; legacy ranges default to Loop A → B. */
export function parseBookmarks(raw: string): BookmarkMap {
  const parsed: BookmarkMap = Object.create(null) as BookmarkMap;

  try {
    const source: unknown = JSON.parse(raw);
    if (!source || typeof source !== "object" || Array.isArray(source)) return parsed;

    for (const [videoId, value] of Object.entries(source)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      const start = entry.start;
      const end = entry.end;
      if (typeof start !== "number" || !Number.isFinite(start) || typeof end !== "number" || !Number.isFinite(end)) continue;

      const mode = entry.mode === "stop" || entry.mode === "off" ? entry.mode : "loop";
      parsed[videoId] = {
        start: Math.max(0, start),
        end: Math.max(0, end),
        // v1.2 bookmarks had no mode; preserve them as automatic A/B loops.
        mode,
      };
    }
  } catch {
    // A damaged settings value should not prevent the plugin from starting.
  }

  return parsed;
}

/** Keep the most recently edited 200 tracks to bound the settings value. */
export function pruneBookmarks(bookmarks: BookmarkMap): BookmarkMap {
  const entries = Object.entries(bookmarks);
  if (entries.length <= MAX_SAVED_TRACKS) return bookmarks;

  const pruned: BookmarkMap = Object.create(null) as BookmarkMap;
  for (const [videoId, markers] of entries.slice(-MAX_SAVED_TRACKS)) pruned[videoId] = markers;
  return pruned;
}

export function markersForTrack(bookmarks: BookmarkMap, videoId: string): TrackMarkers {
  return videoId ? { ...(bookmarks[videoId] ?? DEFAULT_MARKERS) } : { ...DEFAULT_MARKERS };
}
