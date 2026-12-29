import { afterEach, describe, expect, test, vi } from "vitest";
import { decodeEnvelope, decodeFrame, encodeFrame, MESSAGE, type MessageType, type RoomState } from "../listen-together/protocol.ts";
import {
  isAllowedListenTogetherServerUrl,
  ListenTogetherRoom,
  type GuestPlaybackSnapshot,
  type RoomEvents,
} from "../listen-together/room.ts";
import { FakeSocket } from "./room-socket.ts";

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

function harness(options: { pingIntervalMs?: number; guestPlayback?: () => GuestPlaybackSnapshot | undefined } = {}) {
  const sockets: FakeSocket[] = [];
  const seen: {
    joinRequests: unknown[];
    playback: unknown[];
    sync: unknown[];
    bufferWait: unknown[];
    bufferComplete: unknown[];
    order: string[];
    states: string[];
    members: unknown[];
    rejected: string[];
    closed: string[];
    drift: unknown[];
    sessions: unknown[];
  } = {
    joinRequests: [],
    playback: [],
    sync: [],
    bufferWait: [],
    bufferComplete: [],
    order: [],
    states: [],
    members: [],
    rejected: [],
    closed: [],
    drift: [],
    sessions: [],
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
      playback: (action, from) => {
        seen.order.push("playback");
        seen.playback.push({ action, from });
      },
      sync: (state) => {
        seen.order.push("sync");
        seen.sync.push(state);
      },
      bufferWait: (payload) => {
        seen.order.push("bufferWait");
        seen.bufferWait.push(payload);
      },
      bufferComplete: (payload) => {
        seen.order.push("bufferComplete");
        seen.bufferComplete.push(payload);
      },
      members: (users) => seen.members.push(users),
      session: (session) => seen.sessions.push(session),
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
  vi.restoreAllMocks();
});

describe("ListenTogetherRoom", () => {
  test("negotiates the protocol before anything else", async () => {
    const { room, seen, socket } = await connected();
    expect(room.state).toBe("connected");
    expect(socket.binaryType).toBe("arraybuffer");
    expect(seen.states).toEqual(["connecting", "connected"]);
    expect(socket.last()).toMatchObject({
      type: MESSAGE.CLIENT_CAPABILITIES,
      payload: { supportsProtobuf: true, supportsCompression: true, features: expect.arrayContaining(["request_id"]) },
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

  test("a small action cannot overtake the compressed queue that precedes it", async () => {
    const { room, socket } = await connected();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, { ...SERVER_CAPS, supportsCompression: true });
    const start = socket.sent.length;
    room.hostPublish({ action: "sync_queue", queue: [{ id: "a", title: "title".repeat(80), artist: "artist", duration: 123 }] });
    room.hostPublish({ action: "seek", position: 1000 });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(start + 2));
    expect(decodeEnvelope(socket.sent[start]!).compressed).toBe(true);
    expect(await decodeFrame(socket.sent[start]!)).toMatchObject({ payload: { action: "sync_queue" } });
    expect(socket.last()).toMatchObject({ payload: { action: "seek" } });
    room.close();
  });

  test("only SYNC_PLAYBACK is authoritative on the inbound socket", async () => {
    const { room, socket, seen } = await connected();
    // The server rejects SYNC_PLAYBACK from a client and relays a host's
    // playback_action to the room as SYNC_PLAYBACK.
    room.hostPublish({ action: "seek", position: 5000, revision: 2 });
    expect(socket.last()).toMatchObject({ type: MESSAGE.PLAYBACK_ACTION, payload: { action: "seek", position: 5000 } });

    socket.deliver(MESSAGE.SYNC_PLAYBACK, { action: "play", revision: 1 });
    socket.deliver(MESSAGE.PLAYBACK_ACTION, { action: "pause" });
    expect(seen.playback).toEqual([{ action: expect.objectContaining({ action: "play" }), from: "host" }]);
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

  test("sync bursts coalesce and a rate limit is retried only once", async () => {
    vi.useFakeTimers();
    const { room, socket } = await connected();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state: roomState() });
    await joining;

    const before = socket.sent.length;
    for (let i = 0; i < 10; i++) room.requestSync();
    expect(socket.sent).toHaveLength(before + 1);
    expect(socket.last()).toMatchObject({ type: MESSAGE.REQUEST_SYNC });
    socket.deliver(MESSAGE.ERROR, { code: "sync_rate_limited", message: "Retry after 1000 ms" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(socket.last()).toMatchObject({ type: MESSAGE.REQUEST_SYNC });
    expect(socket.sent).toHaveLength(before + 2);
    socket.deliver(MESSAGE.ERROR, { code: "sync_rate_limited", message: "Retry after 1000 ms" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.sent).toHaveLength(before + 2);
    room.requestSync();
    expect(socket.sent).toHaveLength(before + 3);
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
    await vi.advanceTimersByTimeAsync(1_000);
    const mismatch = socket.last().payload as { clientTime: number; sequence: number };
    socket.deliver(MESSAGE.PONG, {
      clientTime: mismatch.clientTime,
      sequence: mismatch.sequence,
      serverReceiveTime: mismatch.clientTime + 1,
      serverSendTime: mismatch.clientTime + 2,
      driftValid: true,
      driftMs: 500,
      stateMismatch: true,
    });
    // The server provides the corrective snapshot with this pong.
    expect(socket.last().type).toBe(MESSAGE.PING);
    expect(seen.drift).toHaveLength(1);
  });

  test("late server capabilities update features and compressed frames stay ordered", async () => {
    const { room, socket, seen } = await connected();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, {
      ...SERVER_CAPS,
      supportsCompression: true,
      features: ["request_id", "drift_report"],
    });
    expect(room.serverFeatures).toEqual(["request_id", "drift_report"]);
    const playback = await encodeFrame(
      MESSAGE.SYNC_PLAYBACK,
      {
        action: "sync_queue",
        queue: [{ id: "a", title: "title".repeat(80), artist: "artist", duration: 123 }],
      } as never,
      0,
      true,
    );
    expect(decodeEnvelope(playback).compressed).toBe(true);
    socket.deliverBytes(playback);
    socket.deliver(MESSAGE.SYNC_STATE, { isPlaying: false, position: 0, lastUpdate: 0, revision: 1 });
    expect(seen.order).toEqual([]);
    await vi.waitFor(() => expect(seen.sync).toHaveLength(1));
    expect(seen.order).toEqual(["playback", "sync"]);
  });

  test("late server capabilities reject an incompatible protocol without reconnecting", async () => {
    vi.useFakeTimers();
    const { room, sockets, seen } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    sockets[0]!.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;

    sockets[0]!.deliver(MESSAGE.SERVER_CAPABILITIES, { ...SERVER_CAPS, supportsProtobuf: false });
    expect(room.state).toBe("error");
    expect(sockets[0]!.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(seen.states.at(-1)).toBe("error");
  });

  test("buffer wait and complete events are dispatched", async () => {
    const { socket, seen } = await connected();
    socket.deliver(MESSAGE.BUFFER_WAIT, { trackId: "a", waitingFor: ["g1", "g2"] });
    socket.deliver(MESSAGE.BUFFER_COMPLETE, { trackId: "a" });
    expect(seen.bufferWait).toEqual([{ trackId: "a", waitingFor: ["g1", "g2"] }]);
    expect(seen.bufferComplete).toEqual([{ trackId: "a" }]);
  });

  test("incoming compressed frames are bounded", async () => {
    const { room, socket, seen } = await connected();
    const frame = await encodeFrame(
      MESSAGE.SYNC_STATE,
      {
        isPlaying: false,
        position: 0,
        lastUpdate: 0,
        revision: 1,
        queue: [{ id: "a", title: "title".repeat(80), artist: "artist", duration: 123 }],
      } as never,
      0,
      true,
    );
    expect(decodeEnvelope(frame).compressed).toBe(true);
    for (let index = 0; index < 65; index += 1) socket.deliverBytes(frame);
    expect(socket.readyState).toBe(3);
    expect(room.state).toBe("disconnected");
    await Promise.resolve();
    expect(seen.sync).toEqual([]);
  });

  test("stale pongs and superseded pings do not disturb the clock", async () => {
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
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, { ...SERVER_CAPS, features: ["request_id", "drift_report"] });
    await opening;

    const ping1 = socket.lastOfType(MESSAGE.PING) as { payload: any };
    await vi.advanceTimersByTimeAsync(1_000);
    // Delay the first pong so its round trip matches later samples, and calibrate before joining.
    socket.deliver(MESSAGE.PONG, {
      clientTime: ping1.payload.clientTime,
      serverReceiveTime: ping1.payload.clientTime + 1,
      serverSendTime: ping1.payload.clientTime + 2,
      sequence: ping1.payload.sequence,
      driftValid: false,
      driftMs: 0,
      stateMismatch: false,
    });
    expect(room.serverTimeNow()).toBeDefined();

    const state = roomState();
    state.currentTrack = { id: "a", title: "A", artist: "X", duration: 1 };
    state.queue = [{ id: "b", title: "B", artist: "Y", duration: 1 }];
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state });
    await joining;

    await vi.advanceTimersByTimeAsync(1_000);
    const ping3 = socket.lastOfType(MESSAGE.PING) as { payload: any };
    await vi.advanceTimersByTimeAsync(1_000);
    const ping4 = socket.lastOfType(MESSAGE.PING) as { payload: any };
    expect(ping3.payload.hasPosition).toBe(true);
    expect(ping4.payload.sequence).toBeGreaterThan(ping3.payload.sequence);

    socket.deliver(MESSAGE.PONG, {
      clientTime: ping3.payload.clientTime,
      serverReceiveTime: ping3.payload.clientTime + 1,
      serverSendTime: ping3.payload.clientTime + 2,
      sequence: ping3.payload.sequence,
      driftValid: true,
      driftMs: -50,
      stateMismatch: false,
    });
    expect(seen.drift).toEqual([{ positionMs: 1_000, capturedAtServerTime: ping3.payload.positionCapturedAtServerTime, driftMs: -50 }]);
    const clock = room.serverTimeNow();
    socket.deliver(MESSAGE.PONG, {
      clientTime: ping3.payload.clientTime,
      serverReceiveTime: ping3.payload.clientTime + 500,
      serverSendTime: ping3.payload.clientTime + 501,
      sequence: ping1.payload.sequence,
      driftValid: false,
      driftMs: 0,
      stateMismatch: false,
    });
    expect(room.serverTimeNow()).toBe(clock);
  });

  test("emits the session token when a room is created or joined", async () => {
    const { room, socket, seen } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    socket.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;
    expect(seen.sessions.at(-1)).toEqual({
      serverUrl: "wss://test.invalid/ws",
      roomCode: "ABCDEFGH",
      userId: "host",
      sessionToken: "token",
      isHost: true,
    });

    const joining = room.joinRoom("ABCDEFGH", "Guest");
    await Promise.resolve();
    socket.deliver(MESSAGE.JOIN_APPROVED, {
      roomCode: "ABCDEFGH",
      userId: "guest",
      sessionToken: "guest-token",
      state: roomState(),
    });
    await joining;
    expect(seen.sessions.at(-1)).toEqual({
      serverUrl: "wss://test.invalid/ws",
      roomCode: "ABCDEFGH",
      userId: "guest",
      sessionToken: "guest-token",
      isHost: false,
    });
  });

  test("resumes with a saved token and resolves once the room is restored", async () => {
    const { room, sockets, seen } = harness();
    const opening = room.resume("saved-token", "ABCDEFGH");
    const socket = sockets[0]!;
    socket.open();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    expect(socket.lastOfType(MESSAGE.RECONNECT)).toMatchObject({ payload: { sessionToken: "saved-token" } });
    const state = roomState();
    socket.deliver(MESSAGE.RECONNECTED, { roomCode: "ABCDEFGH", userId: "u1", state, isHost: true });
    await expect(opening).resolves.toEqual(state);
    expect(room.isHost).toBe(true);
    expect(room.roomCode).toBe("ABCDEFGH");
    expect(seen.closed).toEqual([]);
  });

  test("a silent reconnect retries and a successful reply cancels the deadline", async () => {
    vi.useFakeTimers();
    const { room, sockets } = harness();
    const opening = room.resume("saved-token", "ABCDEFGH");
    sockets[0]!.open();
    sockets[0]!.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    await vi.advanceTimersByTimeAsync(20_001);
    const retry = sockets[1]!;
    retry.open();
    retry.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    const state = roomState();
    retry.deliver(MESSAGE.RECONNECTED, { roomCode: "ABCDEFGH", userId: "u1", state, isHost: false });
    await expect(opening).resolves.toEqual(state);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(2);
    expect(room.state).toBe("connected");
    room.close();
  });

  test("a terminal error rejects a pending resume and closes the room", async () => {
    const { room, sockets, seen } = harness();
    const opening = room.resume("stale-token", "ABCDEFGH");
    const socket = sockets[0]!;
    socket.open();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    socket.deliver(MESSAGE.ERROR, { code: "session_expired", message: "Session expired" });
    await expect(opening).rejects.toThrow("Session expired");
    expect(seen.closed).toEqual(["Session expired"]);
    expect(room.state).toBe("disconnected");
  });

  test("closing locally does not send leave_room, so the server session can resume", async () => {
    const { room, socket } = await connected();
    const created = room.createRoom("Host");
    await Promise.resolve();
    socket.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;
    room.close();
    expect(socket.lastOfType(MESSAGE.LEAVE_ROOM)).toBeUndefined();
  });

  test("user_reconnected preserves the host role", async () => {
    const { room, socket } = await connected();
    const state = roomState();
    state.users = [
      { userId: "host-1", username: "Host", isHost: true, isConnected: true },
      { userId: "guest-1", username: "Guest", isHost: false, isConnected: true },
    ];
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    socket.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "guest-1", sessionToken: "t2", state });
    await joining;

    socket.deliver(MESSAGE.USER_DISCONNECTED, { userId: "host-1", username: "Host" });
    socket.deliver(MESSAGE.USER_RECONNECTED, { userId: "host-1", username: "Host" });
    expect(room.users.find((user) => user.userId === "host-1")).toMatchObject({ isHost: true, isConnected: true });
  });

  test("a pending join is resubmitted after the socket drops", async () => {
    vi.useFakeTimers();
    const { room, sockets, seen } = await connected();
    const state = roomState();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    expect(sockets[0]!.last()).toMatchObject({
      type: MESSAGE.JOIN_ROOM,
      payload: { roomCode: "ABCDEFGH", username: "Guest" },
    });
    sockets[0]!.close();
    expect(room.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(5);
    const second = sockets[1]!;
    second.open();
    second.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    expect(second.last()).toMatchObject({
      type: MESSAGE.JOIN_ROOM,
      payload: { roomCode: "ABCDEFGH", username: "Guest" },
    });
    second.deliver(MESSAGE.JOIN_APPROVED, { roomCode: "ABCDEFGH", userId: "u2", sessionToken: "t2", state });
    await expect(joining).resolves.toEqual(state);
    expect(room.roomCode).toBe("ABCDEFGH");
    expect(seen.closed).toEqual([]);
  });

  test("session_not_found during reconnect retries fifteen times then clears the room", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { room, sockets, seen } = harness();
    const opening = room.resume("saved-token", "ABCDEFGH");
    const failure = opening.then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    let socket = sockets[0]!;
    socket.open();
    socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    expect(socket.last()).toMatchObject({ type: MESSAGE.RECONNECT, payload: { sessionToken: "saved-token" } });
    socket.deliver(MESSAGE.ERROR, { code: "session_not_found", message: "Session is still active" });
    for (let retry = 1; retry <= 15; retry += 1) {
      await vi.advanceTimersByTimeAsync(2 ** (retry - 1));
      expect(sockets).toHaveLength(retry + 1);
      socket = sockets.at(-1)!;
      socket.open();
      socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
      expect(socket.last()).toMatchObject({ type: MESSAGE.RECONNECT, payload: { sessionToken: "saved-token" } });
      socket.deliver(MESSAGE.ERROR, { code: "session_not_found", message: "Session is still active" });
    }
    expect(sockets).toHaveLength(16);
    expect(room.state).toBe("error");
    expect(room.roomCode).toBeUndefined();
    expect(seen.closed).toEqual(["Session is still active"]);
    expect((await failure)?.message).toBe("Session is still active");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(16);
  });

  test("transport reconnect attempts are capped at fifteen and keep the session", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { room, sockets } = harness();
    const opening = room.resume("saved-token", "ABCDEFGH");
    const failure = opening.then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    sockets[0]!.close();
    expect(room.state).toBe("reconnecting");
    for (let retry = 1; retry <= 15; retry += 1) {
      await vi.advanceTimersByTimeAsync(2 ** (retry - 1));
      expect(sockets).toHaveLength(retry + 1);
      sockets.at(-1)!.close();
    }
    expect(sockets).toHaveLength(16);
    expect(room.state).toBe("error");
    expect(room.roomCode).toBe("ABCDEFGH");
    expect((await failure)?.message).toBe("the connection could not be restored");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(16);
  });

  test("stale socket open and close events do not affect the replacement transport", async () => {
    vi.useFakeTimers();
    const { room, sockets } = await connected();
    const created = room.createRoom("Host");
    expect(sockets[0]!.last()).toMatchObject({ type: MESSAGE.CREATE_ROOM });
    sockets[0]!.deliver(MESSAGE.ROOM_CREATED, { roomCode: "ABCDEFGH", userId: "host", sessionToken: "token" });
    await created;
    const first = sockets[0]!;
    first.close();
    await vi.advanceTimersByTimeAsync(5);
    const second = sockets[1]!;
    second.open();
    second.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
    expect(second.last()).toMatchObject({ type: MESSAGE.RECONNECT });
    const sent = second.sent.length;
    first.open();
    first.close();
    expect(second.sent).toHaveLength(sent);
    expect(room.state).toBe("connected");
  });

  test("closing cancels a pending join retry", async () => {
    vi.useFakeTimers();
    const { room, sockets } = await connected();
    const joining = room.joinRoom("ABCDEFGH", "Guest");
    const failure = joining.then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    sockets[0]!.close();
    expect(room.state).toBe("reconnecting");
    room.close();
    expect(room.state).toBe("disconnected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect((await failure)?.message).toBe("the room was closed");
  });

  test("server clock and ping samples use a monotonic clock", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(9_000_000_000_000);
    const { room, sockets } = harness({ pingIntervalMs: 1_000 });
    try {
      const opening = room.connect();
      const socket = sockets[0]!;
      socket.open();
      socket.deliver(MESSAGE.SERVER_CAPABILITIES, SERVER_CAPS);
      await opening;
      const ping = socket.last() as { type: MessageType; payload: { clientTime: number; sequence: number } };
      expect(ping.type).toBe(MESSAGE.PING);
      expect(ping.payload.clientTime).toBeLessThan(9_000_000_000_000);
      socket.deliver(MESSAGE.PONG, {
        clientTime: ping.payload.clientTime,
        serverReceiveTime: 9_000_000_000_001,
        serverSendTime: 9_000_000_000_002,
        sequence: ping.payload.sequence,
        driftValid: false,
        driftMs: 0,
        stateMismatch: false,
      });
      const before = room.serverTimeNow();
      expect(before).toBeDefined();
      expect(before!).toBeGreaterThan(8_000_000_000_000);
      now.mockReturnValue(9_000_000_000_000 + 1_000_000_000);
      const after = room.serverTimeNow();
      expect(Math.abs(after! - before!)).toBeLessThan(10_000);
    } finally {
      now.mockRestore();
      room.close();
    }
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
