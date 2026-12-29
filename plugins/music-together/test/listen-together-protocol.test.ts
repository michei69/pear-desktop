import { crc32, gzipSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
  decodeEnvelope,
  decodeFrame,
  decodeMessage,
  encodeFrame,
  encodeMessage,
  MESSAGE,
  PROTOCOL_FEATURES,
  roomStateHash,
  type PlaybackActionPayload,
  type RoomState,
  type SyncStatePayload,
  type TrackInfo,
} from "../listen-together/protocol.ts";

const track = (id: string, extra: Partial<TrackInfo> = {}): TrackInfo => ({
  id,
  title: `Title ${id}`,
  artist: "Artist",
  duration: 213000,
  ...extra,
});

const room = (): RoomState => ({
  roomCode: "ABCDEFGH",
  hostId: "host-1",
  users: [
    { userId: "host-1", username: "Host", isHost: true, isConnected: true },
    { userId: "guest-1", username: "Guest", isHost: false, isConnected: true },
  ],
  currentTrack: track("dQw4w9WgXcQ", { album: "Album", thumbnail: "https://img", suggestedBy: "guest-1" }),
  isPlaying: true,
  position: 42000,
  lastUpdate: 1_700_000_000_000,
  volume: 0.5,
  queue: [track("a"), track("b")],
  revision: 7,
  queueTitle: "My queue",
});

const roundTrip = <E extends Parameters<typeof encodeMessage>[0]>(type: E, payload: Parameters<typeof encodeMessage<E>>[1]) => {
  const bytes = encodeMessage(type, payload, 42);
  const decoded = decodeMessage(bytes);
  expect(decoded.type).toBe(type);
  expect(decoded.requestId).toBe(42);
  return decoded.payload as never;
};

describe("Listen Together protocol", () => {
  test("envelope carries the type, request id and payload", () => {
    const bytes = encodeMessage(MESSAGE.JOIN_ROOM, { roomCode: "ROOM1234", username: "me" }, 99);
    const envelope = decodeEnvelope(bytes);
    expect(envelope).toMatchObject({ type: MESSAGE.JOIN_ROOM, requestId: 99, compressed: false });
    expect(envelope.payload.length).toBeGreaterThan(0);
    expect(decodeMessage(bytes).payload).toEqual({ roomCode: "ROOM1234", username: "me" });
  });

  test("playback actions keep every optional field", () => {
    const payload: PlaybackActionPayload = {
      action: "change_track",
      trackId: "abc",
      position: 1234,
      trackInfo: track("abc", { album: "A", thumbnail: "T", suggestedBy: "u" }),
      insertNext: true,
      queue: [track("x"), track("y")],
      queueTitle: "Q",
      volume: 0.5,
      serverTime: 111,
      revision: 4,
      capturedAtServerTime: 222,
      replaceQueue: true,
      originUserId: "u",
      hostSequence: 9,
    };
    expect(roundTrip(MESSAGE.PLAYBACK_ACTION, payload)).toEqual(payload);
  });

  test("zero and absent fields decode to the server-side defaults", () => {
    const minimal: PlaybackActionPayload = { action: "play" };
    expect(roundTrip(MESSAGE.PLAYBACK_ACTION, minimal)).toMatchObject({
      action: "play",
      revision: 0,
      replaceQueue: false,
      position: 0,
      queue: [],
      volume: 1,
    });
    // Zero and empty are real values, not "absent": muted volume, position 0
    // and an empty queue replacement all have to survive the codec.
    expect(roundTrip(MESSAGE.PLAYBACK_ACTION, { action: "set_volume", volume: 0 })).toMatchObject({
      action: "set_volume",
      volume: 0,
    });
    expect(roundTrip(MESSAGE.PLAYBACK_ACTION, { action: "sync_queue", queue: [] })).toMatchObject({
      action: "sync_queue",
      queue: [],
    });
    expect(roundTrip(MESSAGE.PLAYBACK_ACTION, { action: "change_track", trackInfo: track("a") })).toMatchObject({
      position: 0,
      queue: [],
    });
    const state: SyncStatePayload = { isPlaying: false, position: 0, lastUpdate: 0 };
    expect(roundTrip(MESSAGE.SYNC_STATE, state)).toMatchObject({ currentTrack: null, isPlaying: false, position: 0 });
  });

  test("a joined room state keeps users, tracks and volume", () => {
    const payload = { roomCode: "ABCDEFGH", userId: "guest-1", sessionToken: "token", state: room() };
    expect(roundTrip(MESSAGE.JOIN_APPROVED, payload)).toEqual(payload);
  });

  test("capabilities list the protocol features", () => {
    const payload = {
      supportsProtobuf: true,
      supportsCompression: false,
      clientVersion: "4.0.0",
      features: PROTOCOL_FEATURES,
    };
    expect(roundTrip(MESSAGE.CLIENT_CAPABILITIES, payload)).toEqual(payload);
  });

  test("ping/pong carry the clock samples", () => {
    const ping = {
      clientTime: 10,
      sequence: 3,
      hasPosition: true,
      trackId: "t",
      position: 5,
      positionCapturedAtServerTime: 6,
      hasStateHash: true,
      stateHash: 123,
    };
    expect(roundTrip(MESSAGE.PING, ping)).toEqual(ping);
    const pong = {
      clientTime: 10,
      serverReceiveTime: 20,
      serverSendTime: 21,
      sequence: 3,
      driftValid: true,
      driftMs: -2,
      stateMismatch: false,
    };
    expect(roundTrip(MESSAGE.PONG, pong)).toEqual(pong);
  });

  test("payloadless messages encode an empty payload", () => {
    const bytes = encodeMessage(MESSAGE.LEAVE_ROOM, null);
    expect(decodeEnvelope(bytes).payload.length).toBe(0);
    expect(decodeMessage(bytes).payload).toBeNull();
  });

  test("a room state hash is the server's CRC-32 over the ids", () => {
    const queue = [track("a"), track("b")];
    const expected = crc32(Buffer.from("current\na\nb\n")) >>> 0;
    expect(roomStateHash("current", queue)).toBe(expected);
    expect(roomStateHash(null, [])).toBe(crc32(Buffer.from("\n")) >>> 0);
  });

  test("unknown types and mismatched room responses are rejected", () => {
    expect(() => decodeEnvelope(new Uint8Array([10, 3, 0x66, 0x6f, 0x6f]))).toThrow(/unsupported/);
    const bad = { roomCode: "ROOM1", userId: "u", sessionToken: "t", state: { ...room(), roomCode: "OTHER" } };
    expect(() => encodeMessage(MESSAGE.JOIN_APPROVED, bad)).not.toThrow();
    expect(() => decodeMessage(encodeMessage(MESSAGE.JOIN_APPROVED, bad))).toThrow(/does not match/);
  });

  test("malformed protobuf tags and lengths are rejected", () => {
    const cases = [
      "00", // field number zero
      "0a80", // truncated length varint
      "0880808080808080808002", // overflowing varint
      "0affffffffffffffffff01", // negative field length
      "808080801000", // tag above 32 bits
      "8080808080808080800100", // signed negative tag
      "0d01", // truncated fixed32
      "0b", // unsupported wire type
    ];
    for (const hex of cases) {
      const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
      expect(() => decodeEnvelope(bytes), hex).toThrow();
      expect(() => decodeFrame(bytes), hex).toThrow();
    }
  });

  test("decodeFrame decodes plain frames synchronously and gzip frames asynchronously", async () => {
    const plain = encodeMessage(MESSAGE.JOIN_ROOM, { roomCode: "ROOM1234", username: "me" }, 7);
    const decodedPlain = decodeFrame(plain);
    expect(decodedPlain).not.toBeInstanceOf(Promise);
    expect(decodedPlain).toEqual({ type: MESSAGE.JOIN_ROOM, payload: { roomCode: "ROOM1234", username: "me" }, requestId: 7 });

    const payload = encodeMessage(MESSAGE.SYNC_STATE, {
      currentTrack: track("a"),
      isPlaying: true,
      position: 10,
      lastUpdate: 20,
      queue: Array.from({ length: 200 }, (_, i) => track(`t${i}`)),
      volume: 0.5,
      revision: 3,
      queueTitle: "Mix",
    });
    const envelope = decodeEnvelope(payload);
    const compressed = gzipSync(envelope.payload);
    expect(compressed.length).toBeLessThan(envelope.payload.length);
    const frame = compressedFrame(envelope.type, compressed, 9);
    const pending = decodeFrame(frame);
    expect(pending).toBeInstanceOf(Promise);
    const decoded = await pending;
    expect(decoded.type).toBe(MESSAGE.SYNC_STATE);
    expect(decoded.requestId).toBe(9);
    expect(decoded.payload).toMatchObject({ revision: 3, queueTitle: "Mix", volume: 0.5 });
    expect((decoded.payload as SyncStatePayload).queue).toHaveLength(200);
    expect(() => decodeMessage(frame)).toThrow(/compressed/);
  });

  test("decodeFrame rejects corrupt gzip and oversized decompressed payloads", async () => {
    const corrupt = compressedFrame(MESSAGE.PING, new Uint8Array([1, 2, 3, 4]), 0);
    await expect(decodeFrame(corrupt)).rejects.toThrow(/Invalid compressed/);

    const truncated = gzipSync(encodeMessage(MESSAGE.PING, { clientTime: 1, sequence: 2 }));
    await expect(decodeFrame(compressedFrame(MESSAGE.PING, truncated.subarray(0, truncated.length - 4), 0))).rejects.toThrow(
      /Invalid compressed/,
    );

    const bomb = gzipSync(new Uint8Array(2 * 1024 * 1024 + 1));
    await expect(decodeFrame(compressedFrame(MESSAGE.PING, bomb, 0))).rejects.toThrow(/exceeds the size limit/);
  });

  test("negotiated compression fits a large payload inside the envelope cap and leaves small frames plain", async () => {
    const action = { action: "sync_queue", queue: [track("x", { title: "x".repeat(270000) })] };
    expect(() => encodeMessage(MESSAGE.PLAYBACK_ACTION, action)).toThrow(/envelope exceeds/);
    const frame = await encodeFrame(MESSAGE.PLAYBACK_ACTION, action, 12, true);
    expect(decodeEnvelope(frame).compressed).toBe(true);
    expect(await decodeFrame(frame)).toMatchObject({ payload: action, requestId: 12 });
    expect(encodeFrame(MESSAGE.PING, { sequence: 1, clientTime: 2 }, 13, true)).toBeInstanceOf(Uint8Array);
  });
});

function varint(value: number): number[] {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 128n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return bytes;
}

function bytesField(field: number, value: Uint8Array): number[] {
  return [...varint(field * 8 + 2), ...varint(value.length), ...value];
}

function compressedFrame(type: string, payload: Uint8Array, requestId: number): Uint8Array {
  return Uint8Array.from([
    ...bytesField(1, new TextEncoder().encode(type)),
    ...bytesField(2, payload),
    ...varint(3 * 8),
    1,
    ...varint(4 * 8),
    ...varint(requestId),
  ]);
}
