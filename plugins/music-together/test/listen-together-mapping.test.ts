import { describe, expect, test } from "vitest";
import { playbackAction, publishableQueue, queueAction, roomQueue, trackInfo, upcomingTracks } from "../listen-together/mapping.ts";
import { reconcileHostQueue } from "../listen-together/queue.ts";

const current = { videoId: "a", title: "A", artist: "X", durationSeconds: 213, album: "Al", thumbnail: "T" };
const next = { videoId: "b", title: "B", artist: "Y", durationSeconds: 100 };

describe("listen together mapping", () => {
  test("tracks convert both ways", () => {
    expect(trackInfo(current)).toEqual({ id: "a", title: "A", artist: "X", duration: 213000, album: "Al", thumbnail: "T" });
    expect(roomQueue([trackInfo(current)])).toEqual([{ videoId: "a", ownerId: "host" }]);
  });

  test("the room queue is the rows after the current one", () => {
    expect(upcomingTracks([current, next], "a")).toEqual([trackInfo(next)]);
    expect(upcomingTracks([current, next], "missing")).toEqual([trackInfo(current), trackInfo(next)]);
    expect(upcomingTracks([], undefined)).toEqual([]);
    // Duplicate occurrences use the selected row, not the first matching id.
    const repeated = [current, { ...current }, next];
    expect(upcomingTracks(repeated, "a", 1)).toEqual([trackInfo(next)]);
    expect(upcomingTracks(repeated, "a", 0)).toEqual([trackInfo(current), trackInfo(next)]);
    expect(upcomingTracks(repeated, "a", 2)).toEqual([trackInfo(current), trackInfo(next)]);
  });

  test("host publications replace the queue and carry the timeline", () => {
    expect(queueAction([trackInfo(current)], "a", "Q")).toMatchObject({
      action: "sync_queue",
      trackId: "a",
      queueTitle: "Q",
      queue: [trackInfo(current)],
    });
    expect(queueAction([trackInfo(current)])).not.toHaveProperty("trackId");
    expect(queueAction([trackInfo(current)])).not.toHaveProperty("queueTitle");
    expect(playbackAction(trackInfo(current), 42000, 3, [trackInfo(next)])).toMatchObject({
      action: "change_track",
      trackId: "a",
      trackInfo: trackInfo(current),
      position: 42000,
      revision: 3,
      queue: [trackInfo(next)],
      replaceQueue: true,
    });
  });

  test("the published queue stays inside metroserver's limits", () => {
    const many = Array.from({ length: 1_001 }, (_, index) => trackInfo({ ...current, videoId: `id${index}` }));
    expect(publishableQueue(many)).toHaveLength(1_000);
    const heavy = Array.from({ length: 3 }, (_, index) => trackInfo({ ...current, videoId: `big${index}`, title: "t".repeat(100_000) }));
    // 200 KiB is the server's byte limit; tracks past it are not published.
    expect(publishableQueue(heavy)).toHaveLength(2);
  });

  test("remote edits preserve duplicate occurrences, local moves and unpublished rows", () => {
    const tracks = (ids: string) => ids.split("").map((id) => ({ ...trackInfo(current), id }));
    const merged = (local: string) => reconcileHostQueue(tracks("aba"), roomQueue(tracks(local)), tracks("bca")).map((row) => row.videoId);
    expect(merged("abax")).toEqual(["b", "c", "a", "x"]);
    expect(merged("baax")).toEqual(["b", "c", "a", "x"]);
    expect(merged("ax")).toEqual(["c", "a", "x"]);
  });
});
