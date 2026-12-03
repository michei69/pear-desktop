import { describe, expect, test } from "vitest";
import {
  guestEvent,
  hostAction,
  playbackAction,
  publishableQueue,
  queueAction,
  queueTracks,
  roomQueue,
  trackInfo,
  upcomingTracks,
} from "../listen-together/mapping.ts";

const current = { videoId: "a", title: "A", artist: "X", durationSeconds: 213, album: "Al", thumbnail: "T" };
const next = { videoId: "b", title: "B", artist: "Y", durationSeconds: 100 };

describe("listen together mapping", () => {
  test("tracks convert both ways", () => {
    expect(trackInfo(current)).toEqual({ id: "a", title: "A", artist: "X", duration: 213000, album: "Al", thumbnail: "T" });
    expect(roomQueue([trackInfo(current)])).toEqual([{ videoId: "a", ownerId: "host" }]);
    expect(
      queueTracks(
        [
          { videoId: "a", ownerId: "u" },
          { videoId: "missing", ownerId: "u" },
        ],
        [current],
      ),
    ).toEqual([trackInfo(current)]);
  });

  test("the room queue is the rows after the current one", () => {
    expect(upcomingTracks([current, next], "a")).toEqual([trackInfo(next)]);
    expect(upcomingTracks([current, next], "missing")).toEqual([trackInfo(current), trackInfo(next)]);
    expect(upcomingTracks([], undefined)).toEqual([]);
  });

  test("host publications replace the queue and carry the timeline", () => {
    expect(queueAction([trackInfo(current)], "Q")).toMatchObject({ action: "sync_queue", queueTitle: "Q" });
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

  test("guest actions become the host's own events", () => {
    expect(guestEvent({ action: "play" }, () => -1)).toEqual({ type: "SYNC_PROGRESS", payload: { state: 1 } });
    expect(guestEvent({ action: "pause", position: 42000 }, () => -1)).toEqual({
      type: "SYNC_PROGRESS",
      payload: { state: 2, progress: 42 },
    });
    expect(guestEvent({ action: "seek", position: 42000 }, () => -1)).toEqual({ type: "SYNC_PROGRESS", payload: { progress: 42 } });
    expect(guestEvent({ action: "change_track", trackId: "a" }, () => 2)).toEqual({ type: "SET_INDEX", payload: { index: 2 } });
    expect(guestEvent({ action: "change_track", trackId: "x" }, () => -1)).toBeNull();
    expect(guestEvent({ action: "skip_next" }, () => -1, 2)).toEqual({ type: "SET_INDEX", payload: { index: 3 } });
    expect(guestEvent({ action: "skip_prev" }, () => -1, 0)).toEqual({ type: "SET_INDEX", payload: { index: 0 } });
    expect(guestEvent({ action: "queue_add", queue: [trackInfo(next)], insertNext: true }, () => -1, 2)).toEqual({
      type: "ADD_SONGS",
      payload: { videoList: [{ videoId: "b", ownerId: "host" }], index: 3 },
    });
    expect(guestEvent({ action: "queue_remove", trackId: "b" }, (id) => (id === "b" ? 1 : -1))).toEqual({
      type: "REMOVE_SONG",
      payload: { index: 1 },
    });
    expect(guestEvent({ action: "queue_clear" }, () => -1)).toEqual({ type: "CLEAR_QUEUE", payload: null });
  });

  test("host events become room actions", () => {
    expect(hostAction({ type: "CLEAR_QUEUE", payload: null }, [])).toMatchObject({ action: "sync_queue", queue: [] });
    expect(hostAction({ type: "SYNC_PROGRESS", payload: { progress: 4.2 } }, [trackInfo(current)])).toMatchObject({
      action: "seek",
      position: 4200,
    });
  });
});
