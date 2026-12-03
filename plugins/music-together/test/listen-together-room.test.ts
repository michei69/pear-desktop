import { afterEach, describe, expect, test, vi } from "vitest";
import { decodeMessage, encodeMessage, MESSAGE, type MessageType, type RoomState } from "../listen-together/protocol.ts";
import {
  isAllowedListenTogetherServerUrl,
  ListenTogetherRoom,
  type GuestPlaybackSnapshot,
  type RoomEvents,
  type WebSocketLike,
} from "../listen-together/room.ts";

const SERVER_CAPS = { supportsProtobuf: true, supportsCompression: false, serverVersion: "1", features: [], canHost: true };

const roomState = (code = "ABCDEFGH"): RoomState => ({
  roomCode: code,
  hostId: "host-1",
  users: [{ userId: "host-1", username: "Host", isHost: true, isConnected: true }],
  isPlaying: true,
  position: 1000,
  lastUpdate: 1,
  volume: 1,
  queue: [],
  revision: 0,
});

class FakeSocket implements WebSocketLike {
  readyState = 0;
  // Browsers start at "blob"; the room must ask for ArrayBuffer frames.
  binaryType = "blob";
  readonly sent: Uint8Array[] = [];
  #listeners = new Map<string, ((event: never) => void)[]>();

  send(data: Uint8Array) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#emit("close", {});
  }

  addEventListener(type: string, listener: (event: never) => void) {
    const list = this.#listeners.get(type) ?? [];
    list.push(listener);
    this.#listeners.set(type, list);
  }

  open() {
    this.readyState = 1;
    this.#emit("open", {});
  }

  deliver(type: MessageType, payload: unknown) {
    const bytes = encodeMessage(type, payload as never);
    this.#emit("message", { data: bytes.buffer });
  }

  last() {
    return decodeMessage(this.sent.at(-1)!);
  }

  #emit(type: string, event: unknown) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event as never);
  }
}

function harness(options: { pingIntervalMs?: number; guestPlayback?: () => GuestPlaybackSnapshot | undefined } = {}) {
  const sockets: FakeSocket[] = [];
  const seen: {
    joinRequests: unknown[];
    playback: unknown[];
    sync: unknown[];
    states: string[];
    members: unknown[];
    rejected: string[];
    closed: string[];
    drift: unknown[];
  } = {
    joinRequests: [],
    playback: [],
    sync: [],
    states: [],
    members: [],
    rejected: [],
    closed: [],
    drift: [],
  };
  const room = new ListenTogetherRoom({
    serverUrl: "wss://test.invalid/ws",
    clientVersion: "4.0.0",
    pingIntervalMs: options.pingIntervalMs ?? 0,
    reconnectBaseMs: 1,
    ...(options.guestPlayback ? { guestPlayback: options.guestPlayback } : {}),
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    events: {
      state: (state) => seen.states.push(state),
      joinRequest: (request) => seen.joinRequests.push(request),
      playback: (action, from) => seen.playback.push({ action, from }),
      sync: (state) => seen.sync.push(state),
      members: (users) => seen.members.push(users),
      joinRejected: (reason) => seen.rejected.push(reason),
      closed: (reason) => seen.closed.push(reason),
      drift: (sample) => seen.drift.push(sample),
    } satisfies Partial<RoomEvents>,
  });
  return { room, sockets, seen };
}

async function connected() {
  const harnessed = harness();
  const opening = harnessed.room.connect();
  const socket = harnessed.sockets[0]!;
  socket.open();
  expect(socket.last()).toMatchObject({ type: MESSAGE.CLIENT_CAPABILITIES });
  socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
  await opening;
  return { ...harnessed, socket };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ListenTogetherRoom", () => {
  test("negotiates the protocol before anything else", async () => {
    const { room, seen, socket } = await connected();
    expect(room.state).toBe("connected");
    expect(socket.binaryType).toBe("arraybuffer");
    expect(seen.states).toEqual(["connecting", "connected"]);
    expect(socket.last()).toMatchObject({
      type: MESSAGE.CLIENT_CAPABILITIES,
      payload: { supportsProtobuf: true, features: expect.arrayContaining(["request_id"]) },
    });
  });

  test("creates a room and becomes its host", async () => {
    const { room, socket } = await connected();
    const created = room.createRoom("Me");
    // createRoom awaits the (already connected) transport before sending.
    await Promise.resolve();
    expect(socket.last()).toMatchObject({ type: MESSAGE.CREATE_ROOM, payload: { username: "Me" } });
    socket.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "u1", sessionToken: "token" });
    await expect(created).resolves.toEqual({ roomCode: "ABCDEFGH", userId: "u1", sessionToken: "token" });
    expect(room).toMatchObject({ roomCode: "ABCDEFGH", userId: "u1", isHost: true });
  });

  test("joins a room and receives its state", async () => {
    const { room, socket, seen } = await connected();
    const state = roomState();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    expect(socket.last()).toMatchObject({ type: MESSAGE.JOIN_ROOM, payload: { roomCode: "ABCDEFGH", username: "Guest" } });
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state });
    await expect(joining).resolves.toEqual(state);
    expect(room.isHost).toBe(false);
    expect(room.users).toEqual(state.users);
    expect(seen.members).toContainEqual(state.users);
  });

  test("surfaces join requests and lets the host decide", async () => {
    const { room, socket, seen } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    socket.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;

    socket.deliver(MESSAGE.JOIN_REQUEST, { userId: "guest", username: "Guest" });
    expect(seen.joinRequests).toEqual([{ userId: "guest", username: "Guest" }]);
    room.approveJoin("guest");
    expect(socket.last()).toMatchObject({ type: MESSAGE.APPROVE_JOIN, payload: { userId: "guest" } });
    room.rejectJoin("guest", "no room");
    expect(socket.last()).toMatchObject({ type: MESSAGE.REJECT_JOIN, payload: { userId: "guest", reason: "no room" } });
  });

  test("relays host publications and guest actions with their direction", async () => {
    const { room, socket, seen } = await connected();
    // The server rejects SYNC_PLAYBACK from a client and relays a host's
    // playback_action to the room as SYNC_PLAYBACK.
    room.hostPublish({ action: "seek", position: 5000, revision: 2 });
    expect(socket.last()).toMatchObject({ type: MESSAGE.PLAYBACK_ACTION, payload: { action: "seek", position: 5000 } });
    room.guestAction({ action: "play" });
    expect(socket.last()).toMatchObject({ type: MESSAGE.PLAYBACK_ACTION, payload: { action: "play" } });

    socket.deliver(MESSAGE.SYNC_PLAYBACK, { action: "play", revision: 1 });
    socket.deliver(MESSAGE.PLAYBACK_ACTION, { action: "pause" });
    expect(seen.playback).toEqual([
      { action: expect.objectContaining({ action: "play" }), from: "host" },
      { action: expect.objectContaining({ action: "pause" }), from: "guest" },
    ]);
  });

  test("reconnects with the session token and restores the room", async () => {
    vi.useFakeTimers();
    const { room, sockets } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    sockets[0]!.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;

    sockets[0]!.close();
    expect(room.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(5);
    const second = sockets[1]!;
    second.open();
    expect(second.last()).toMatchObject({ type: MESSAGE.CLIENT_CAPABILITIES });
    second.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    expect(second.last()).toMatchObject({ type: MESSAGE.RECONNECT, payload: { sessionToken: "token" } });

    const state = roomState();
    second.deliver(MESSAGE.RECONNECTED, { roomCode: "ABCDEFGH", userId: "host", state, isHost: true });
    expect(room.state).toBe("connected");
    expect(room.room).toEqual(state);
  });

  test("closing the room leaves no timers and no reconnection", async () => {
    vi.useFakeTimers();
    const { room, sockets, seen } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    sockets[0]!.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;

    room.leaveRoom();
    expect(sockets[0]!.last()).toMatchObject({ type: MESSAGE.LEAVE_ROOM });
    const states = seen.states.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(seen.states).toHaveLength(states);
    expect(room.state).toBe("disconnected");
  });

  test("a host change moves the role and the member flags", async () => {
    const { room, socket } = await connected();
    const state = roomState();
    state.users = [
      { userId: "host-1", username: "Host", isHost: true, isConnected: true },
      { userId: "guest-1", username: "Guest", isHost: false, isConnected: true },
    ];
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "guest-1", sessionToken: "t2", state });
    await joining;

    socket.deliver(MESSAGE.HOST_CHANGED, { newHostId: "guest-1", newHostName: "Guest" });
    expect(room.isHost).toBe(true);
    expect(room.users.find((user) => user.userId === "guest-1")?.isHost).toBe(true);
    expect(room.users.find((user) => user.userId === "host-1")?.isHost).toBe(false);
  });

  test("a server error fails a pending join at once", async () => {
    const { room, socket } = await connected();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.ERROR, { code: "room_not_found", message: "Room not found" });
    await expect(joining).rejects.toThrow("Room not found");
  });

  test("a rejected join settles the promise with the reason", async () => {
    const { room, socket, seen } = await connected();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_REJECTED, { reason: "blocked_by_host" });
    await expect(joining).rejects.toThrow("blocked_by_host");
    expect(seen.rejected).toEqual(["blocked_by_host"]);
  });

  test("a terminal server error closes the room and clears its session", async () => {
    const { room, socket, seen } = await connected();
    const state = roomState();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state });
    await joining;

    socket.deliver(MESSAGE.ERROR, { code: "session_not_found", message: "Session not found" });
    expect(seen.closed).toEqual(["Session not found"]);
    expect(room.state).toBe("disconnected");
    expect(room.roomCode).toBeUndefined();
  });

  test("a rate-limited sync is retried after a second", async () => {
    vi.useFakeTimers();
    const { room, socket } = await connected();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state: roomState() });
    await joining;

    room.requestSync();
    expect(socket.last()).toMatchObject({ type: MESSAGE.REQUEST_SYNC });
    socket.deliver(MESSAGE.ERROR, { code: "sync_rate_limited", message: "Retry after 1000 ms" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(socket.last()).toMatchObject({ type: MESSAGE.REQUEST_SYNC });
  });

  test("guest pings carry the desync canary and drift report", async () => {
    vi.useFakeTimers();
    const guestPlayback = (): GuestPlaybackSnapshot => ({
      trackId: "a",
      queue: [{ id: "b", title: "B", artist: "Y", duration: 1 }],
      isPlaying: true,
      positionMs: 1_000,
      settled: true,
    });
    const { room, sockets, seen } = harness({ pingIntervalMs: 1_000, guestPlayback });
    const opening = room.connect();
    const socket = sockets[0]!;
    socket.open();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, {
      ...SERVER_CAPS,
      features: ["request_id", "drift_report", "desync_canary"],
    });
    await opening;

    // Before joining there is no room to hash or report a position for.
    const firstPing = socket.last() as { type: string; payload: any };
    expect(firstPing).toMatchObject({ type: MESSAGE.PING, payload: { hasStateHash: false } });
    socket.deliver(MESSAGE.PONG, {
      clientTime: firstPing.payload.clientTime,
      serverReceiveTime: firstPing.payload.clientTime + 1,
      serverSendTime: firstPing.payload.clientTime + 2,
      sequence: firstPing.payload.sequence,
      driftValid: false,
      driftMs: 0,
      stateMismatch: false,
    });

    const state = roomState();
    state.currentTrack = { id: "a", title: "A", artist: "X", duration: 1 };
    state.queue = [{ id: "b", title: "B", artist: "Y", duration: 1 }];
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state });
    await joining;

    await vi.advanceTimersByTimeAsync(1_000);
    const ping = socket.last() as { type: string; payload: any };
    expect(ping).toMatchObject({
      type: MESSAGE.PING,
      payload: { hasStateHash: true, hasPosition: true, trackId: "a", position: 1_000 },
    });

    socket.deliver(MESSAGE.PONG, {
      clientTime: ping.payload.clientTime,
      serverReceiveTime: ping.payload.clientTime + 1,
      serverSendTime: ping.payload.clientTime + 2,
      sequence: ping.payload.sequence,
      driftValid: true,
      driftMs: -50,
      stateMismatch: false,
    });
    expect(seen.drift).toEqual([{ positionMs: 1_000, capturedAtServerTime: ping.payload.positionCapturedAtServerTime, driftMs: -50 }]);
  });

  test("only secure server URLs are accepted", () => {
    expect(isAllowedListenTogetherServerUrl("wss://metroserverx.meowery.eu/ws")).toBe(true);
    expect(isAllowedListenTogetherServerUrl("wss://host:443/ws")).toBe(true);
    expect(isAllowedListenTogetherServerUrl("ws://host/ws")).toBe(false);
    expect(isAllowedListenTogetherServerUrl("https://host/ws")).toBe(false);
    expect(isAllowedListenTogetherServerUrl("wss://host:99999/ws")).toBe(false);
    expect(isAllowedListenTogetherServerUrl("not a url")).toBe(false);
  });
});
