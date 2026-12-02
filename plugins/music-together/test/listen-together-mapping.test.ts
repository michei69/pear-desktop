import { describe, expect, test } from "vitest";
import {
  guestEvent,
  hostAction,
  playbackAction,
  queueAction,
  queueTracks,
  roomQueue,
  roomRequest,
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
    expect(queueAction([trackInfo(current)], "Q")).toMatchObject({ action: "sync_queue", replaceQueue: true, queueTitle: "Q" });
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

  test("a pear guest's changes become room requests", () => {
    expect(roomRequest({ type: "SET_INDEX", payload: { index: 1 } }, [current, next])).toMatchObject({
      action: "change_track",
      trackId: "b",
      trackInfo: trackInfo(next),
    });
    expect(roomRequest({ type: "SYNC_PROGRESS", payload: { progress: 4.2 } }, [current])).toEqual({ action: "seek", position: 4200 });
    expect(roomRequest({ type: "SYNC_PROGRESS", payload: { state: 2 } }, [current])).toEqual({ action: "pause" });
    expect(roomRequest({ type: "CLEAR_QUEUE", payload: null }, [])).toEqual({ action: "queue_clear" });
    expect(roomRequest({ type: "REMOVE_SONG", payload: { index: 1 } }, [current, next])).toEqual({
      action: "queue_remove",
      trackId: "b",
    });
    // Queue additions need metadata the event does not carry.
    expect(roomRequest({ type: "ADD_SONGS", payload: { videoList: [{ videoId: "c", ownerId: "u" }] } }, [current])).toBeNull();
  });
});
