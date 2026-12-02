import { describe, expect, test } from "vitest";
import { guestEvent, hostAction, playbackAction, queueAction, queueTracks, roomQueue, trackInfo } from "../listen-together/mapping.ts";

const current = { videoId: "a", title: "A", artist: "X", durationSeconds: 213, album: "Al", thumbnail: "T" };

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

  test("host publications replace the queue and carry the timeline", () => {
    expect(queueAction([trackInfo(current)], "Q")).toMatchObject({ action: "sync_queue", replaceQueue: true, queueTitle: "Q" });
    expect(playbackAction(trackInfo(current), 42000, 3)).toMatchObject({ action: "change_track", position: 42000, revision: 3 });
  });

  test("guest actions become the host's own events", () => {
    expect(guestEvent({ action: "play" }, () => -1)).toEqual({ type: "SYNC_PROGRESS", payload: { state: 1 } });
    expect(guestEvent({ action: "seek", position: 42000 }, () => -1)).toEqual({ type: "SYNC_PROGRESS", payload: { progress: 42 } });
    expect(guestEvent({ action: "change_track", trackId: "a" }, () => 2)).toEqual({ type: "SET_INDEX", payload: { index: 2 } });
    expect(guestEvent({ action: "change_track", trackId: "x" }, () => -1)).toBeNull();
    expect(guestEvent({ action: "queue_clear" }, () => -1)).toBeNull();
  });

  test("host events become room actions", () => {
    expect(hostAction({ type: "CLEAR_QUEUE", payload: null }, [])).toMatchObject({ action: "sync_queue", queue: [] });
    expect(hostAction({ type: "SYNC_PROGRESS", payload: { progress: 4.2 } }, [trackInfo(current)])).toMatchObject({
      action: "seek",
      position: 4200,
    });
  });
});
