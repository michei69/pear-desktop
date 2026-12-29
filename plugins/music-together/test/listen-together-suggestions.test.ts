import { afterEach, describe, expect, test, vi } from "vitest";
import { MESSAGE, type TrackInfo } from "../listen-together/protocol.ts";
import { ListenTogetherRoom, type RoomEvents } from "../listen-together/room.ts";
import { FakeSocket } from "./room-socket.ts";
import { menuVideoId, videoIdFromHref } from "../page/suggest-menu.ts";

test("the song menu prefers its row and ignores playlist or malformed targets", () => {
  const links = (...hrefs: string[]) =>
    ({ querySelectorAll: () => hrefs.map((href) => ({ getAttribute: () => href })) }) as unknown as Element;
  const menu = links("playlist?list=PLabc", "watch?v=abcdefghijk&list=RDabc");
  expect(menuVideoId(menu, links("podcast/episode0001"))).toBe("episode0001");
  expect(menuVideoId(menu, undefined)).toBe("abcdefghijk");
  expect(videoIdFromHref("browse/VLtest?v=abcdefghijk")).toBeUndefined();
  expect(videoIdFromHref("watch?v=bad")).toBeUndefined();
});

const SERVER_CAPS = {
  supportsProtobuf: true,
  supportsCompression: false,
  serverVersion: "1",
  features: ["request_id", "suggestion_ack"],
  canHost: true,
};

const track: TrackInfo = { id: "song-1", title: "Song", artist: "Artist", duration: 180000 };

async function connected() {
  const socket = new FakeSocket();
  const seen = {
    submitted: [] as unknown[],
    received: [] as unknown[],
    approved: [] as unknown[],
    rejected: [] as unknown[],
    acks: [] as unknown[],
    suggestionErrors: [] as unknown[],
    errors: [] as unknown[],
  };
  const room = new ListenTogetherRoom({
    serverUrl: "wss://test.invalid/ws",
    clientVersion: "4.0.0",
    pingIntervalMs: 0,
    reconnectBaseMs: 1,
    createSocket: () => socket,
    events: {
      suggestionSubmitted: (value) => seen.submitted.push(value),
      suggestionReceived: (value) => seen.received.push(value),
      suggestionApproved: (value) => seen.approved.push(value),
      suggestionRejected: (value) => seen.rejected.push(value),
      suggestionAck: (value) => seen.acks.push(value),
      suggestionError: (value) => seen.suggestionErrors.push(value),
      error: (value) => seen.errors.push(value),
    } satisfies Partial<RoomEvents>,
  });
  const opening = room.connect();
  socket.open();
  socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
  await opening;
  const created = room.createRoom("Host");
  await Promise.resolve();
  socket.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host-1", sessionToken: "token" });
  await created;
  return { room, socket, seen };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ListenTogetherRoom suggestions", () => {
  test("sends guest suggestions and host decisions with the right payloads", async () => {
    const { room, socket } = await connected();

    expect(room.suggestTrack(track)).toBe(true);
    expect(socket.last()).toMatchObject({ type: MESSAGE.SUGGEST_TRACK, payload: { trackInfo: track } });
    expect(socket.last().requestId).toBeGreaterThan(0);

    expect(room.approveSuggestion("sug-1")).toBe(true);
    expect(socket.last()).toMatchObject({ type: MESSAGE.APPROVE_SUGGESTION, payload: { suggestionId: "sug-1" } });
    expect(socket.last().requestId).toBeGreaterThan(0);

    expect(room.rejectSuggestion("sug-2", "no")).toBe(true);
    expect(socket.last()).toMatchObject({
      type: MESSAGE.REJECT_SUGGESTION,
      payload: { suggestionId: "sug-2", reason: "no" },
    });
  });

  test("surfaces submitted, received, approved and rejected suggestions", async () => {
    const { socket, seen } = await connected();
    const received = { suggestionId: "sug-1", fromUserId: "guest-1", fromUsername: "Guest", trackInfo: track };

    socket.deliver(MESSAGE.SUGGESTION_SUBMITTED, { suggestionId: "sug-1", trackInfo: track });
    socket.deliver(MESSAGE.SUGGESTION_RECEIVED, received);
    socket.deliver(MESSAGE.SUGGESTION_APPROVED, { suggestionId: "sug-1", trackInfo: track });
    socket.deliver(MESSAGE.SUGGESTION_REJECTED, { suggestionId: "sug-1", reason: "no" });

    expect(seen.submitted).toEqual([{ suggestionId: "sug-1", trackInfo: track }]);
    expect(seen.received).toEqual([received]);
    expect(seen.approved).toEqual([{ suggestionId: "sug-1", trackInfo: track }]);
    expect(seen.rejected).toEqual([{ suggestionId: "sug-1", reason: "no" }]);
  });

  test("correlates ACK and ERROR with suggestion decisions", async () => {
    const { room, socket, seen } = await connected();

    room.approveSuggestion("sug-1");
    const approved = socket.last();
    socket.deliver(MESSAGE.ACK, null, approved.requestId);
    expect(seen.acks).toEqual([{ suggestionId: "sug-1", action: "approve" }]);

    room.rejectSuggestion("sug-2");
    const rejected = socket.last();
    socket.deliver(MESSAGE.ERROR, { code: "suggestion_not_found", message: "Not found" }, rejected.requestId);
    expect(seen.suggestionErrors).toEqual([
      {
        action: "reject",
        suggestionId: "sug-2",
        code: "suggestion_not_found",
        message: "Not found",
      },
    ]);
    expect(seen.errors).toHaveLength(1);
  });

  test("correlates ERROR with a guest suggestion send", async () => {
    const { room, socket, seen } = await connected();
    room.suggestTrack(track);
    const suggested = socket.last();
    socket.deliver(MESSAGE.ERROR, { code: "duplicate_suggestion", message: "Already pending" }, suggested.requestId);
    expect(seen.suggestionErrors).toEqual([
      { action: "suggest", trackId: "song-1", code: "duplicate_suggestion", message: "Already pending" },
    ]);
  });
});
