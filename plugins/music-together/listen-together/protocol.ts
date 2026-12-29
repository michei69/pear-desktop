// Listen Together wire protocol: the metroserver's protobuf envelopes and
// payloads, ported field-for-field from Metrolist's PortableMessageCodec.kt
// (which its JVM protobuf generation is tested against). The server speaks
// binary WebSocket frames; see room.ts for the session.

export const MAX_ENVELOPE_BYTES = 256 * 1024;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FIELDS = 16_384;

export const MESSAGE = {
  CREATE_ROOM: "create_room",
  JOIN_ROOM: "join_room",
  LEAVE_ROOM: "leave_room",
  APPROVE_JOIN: "approve_join",
  REJECT_JOIN: "reject_join",
  PLAYBACK_ACTION: "playback_action",
  BUFFER_READY: "buffer_ready",
  KICK_USER: "kick_user",
  TRANSFER_HOST: "transfer_host",
  PING: "ping",
  REQUEST_SYNC: "request_sync",
  RECONNECT: "reconnect",
  SUGGEST_TRACK: "suggest_track",
  APPROVE_SUGGESTION: "approve_suggestion",
  REJECT_SUGGESTION: "reject_suggestion",
  CLIENT_CAPABILITIES: "client_capabilities",
  ROOM_CREATED: "room_created",
  JOIN_REQUEST: "join_request",
  JOIN_APPROVED: "join_approved",
  JOIN_REJECTED: "join_rejected",
  USER_JOINED: "user_joined",
  USER_LEFT: "user_left",
  SYNC_PLAYBACK: "sync_playback",
  BUFFER_WAIT: "buffer_wait",
  BUFFER_COMPLETE: "buffer_complete",
  ERROR: "error",
  PONG: "pong",
  HOST_CHANGED: "host_changed",
  KICKED: "kicked",
  SYNC_STATE: "sync_state",
  RECONNECTED: "reconnected",
  USER_RECONNECTED: "user_reconnected",
  USER_DISCONNECTED: "user_disconnected",
  SUGGESTION_RECEIVED: "suggestion_received",
  SUGGESTION_APPROVED: "suggestion_approved",
  SUGGESTION_REJECTED: "suggestion_rejected",
  SERVER_CAPABILITIES: "server_capabilities",
  ACK: "ack",
  SERVER_RESTARTING: "server_restarting",
  SUGGESTION_SUBMITTED: "suggestion_submitted",
} as const;

export type MessageType = (typeof MESSAGE)[keyof typeof MESSAGE];

export const PROTOCOL_FEATURES = [
  "request_id",
  "origin_tag",
  "drift_report",
  "desync_canary",
  "server_restarting",
  "suggestion_ack",
  "replace_queue",
  "host_sequence",
  "track_revision",
] as const;

export const PLAYBACK_ACTION = {
  PLAY: "play",
  PAUSE: "pause",
  SEEK: "seek",
  SKIP_NEXT: "skip_next",
  SKIP_PREV: "skip_prev",
  CHANGE_TRACK: "change_track",
  QUEUE_ADD: "queue_add",
  QUEUE_REMOVE: "queue_remove",
  QUEUE_CLEAR: "queue_clear",
  SYNC_QUEUE: "sync_queue",
  SET_VOLUME: "set_volume",
} as const;

const KNOWN = new Set<string>(Object.values(MESSAGE));

export interface TrackInfo {
  id: string;
  title: string;
  artist: string;
  album?: string;
  /** Milliseconds. */
  duration: number;
  thumbnail?: string;
  suggestedBy?: string;
}

export interface UserInfo {
  userId: string;
  username: string;
  isHost: boolean;
  isConnected: boolean;
}

export interface RoomState {
  roomCode: string;
  hostId: string;
  users: UserInfo[];
  currentTrack?: TrackInfo;
  isPlaying: boolean;
  /** Milliseconds. */
  position: number;
  lastUpdate: number;
  volume: number;
  queue: TrackInfo[];
  revision: number;
  queueTitle?: string;
}

export interface ClientCapabilities {
  supportsProtobuf: boolean;
  supportsCompression: boolean;
  clientVersion: string;
  features: readonly string[];
}

export interface ServerCapabilities {
  supportsProtobuf: boolean;
  supportsCompression: boolean;
  serverVersion: string;
  features: readonly string[];
  canHost: boolean;
}

export interface PlaybackActionPayload {
  action: string;
  trackId?: string;
  position?: number;
  trackInfo?: TrackInfo;
  insertNext?: boolean;
  queue?: TrackInfo[];
  queueTitle?: string;
  volume?: number;
  serverTime?: number;
  revision?: number;
  capturedAtServerTime?: number;
  replaceQueue?: boolean;
  originUserId?: string;
  hostSequence?: number;
}

export interface SyncStatePayload {
  currentTrack?: TrackInfo | null;
  isPlaying: boolean;
  position: number;
  lastUpdate: number;
  queue?: TrackInfo[];
  volume?: number;
  revision?: number;
  queueTitle?: string;
}

export interface PingPayload {
  clientTime: number;
  sequence: number;
  hasPosition?: boolean;
  trackId?: string;
  position?: number;
  positionCapturedAtServerTime?: number;
  hasStateHash?: boolean;
  stateHash?: number;
}

export interface PongPayload {
  clientTime: number;
  serverReceiveTime: number;
  serverSendTime: number;
  sequence: number;
  driftValid: boolean;
  driftMs: number;
  stateMismatch: boolean;
}

/** Payload of each message type; null for the payloadless ones. */
export interface PayloadMap {
  create_room: { username: string };
  join_room: { roomCode: string; username: string };
  leave_room: null;
  approve_join: { userId: string };
  reject_join: { userId: string; reason?: string };
  playback_action: PlaybackActionPayload;
  buffer_ready: { trackId: string; trackRevision?: number };
  kick_user: { userId: string; reason?: string };
  transfer_host: { newHostId: string };
  ping: PingPayload;
  request_sync: null;
  reconnect: { sessionToken: string };
  suggest_track: { trackInfo: TrackInfo };
  approve_suggestion: { suggestionId: string };
  reject_suggestion: { suggestionId: string; reason?: string };
  client_capabilities: ClientCapabilities;
  room_created: { roomCode: string; userId: string; sessionToken: string };
  join_request: { userId: string; username: string };
  join_approved: { roomCode: string; userId: string; sessionToken: string; state: RoomState };
  join_rejected: { reason: string };
  user_joined: { userId: string; username: string };
  user_left: { userId: string; username: string };
  sync_playback: PlaybackActionPayload;
  buffer_wait: { trackId: string; waitingFor: string[] };
  buffer_complete: { trackId: string };
  error: { code: string; message: string };
  pong: PongPayload;
  host_changed: { newHostId: string; newHostName: string };
  kicked: { reason: string };
  sync_state: SyncStatePayload;
  reconnected: { roomCode: string; userId: string; state: RoomState; isHost: boolean };
  user_reconnected: { userId: string; username: string };
  user_disconnected: { userId: string; username: string };
  suggestion_received: { suggestionId: string; fromUserId: string; fromUsername: string; trackInfo: TrackInfo };
  suggestion_approved: { suggestionId: string; trackInfo: TrackInfo };
  suggestion_rejected: { suggestionId: string; reason?: string };
  server_capabilities: ServerCapabilities;
  ack: null;
  server_restarting: { etaMs: number; reason?: string };
  suggestion_submitted: { suggestionId: string; trackInfo: TrackInfo };
}

export interface Envelope {
  type: MessageType;
  payload: Uint8Array;
  compressed: boolean;
  requestId: number;
}

// ---- protobuf wire helpers --------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

class Writer {
  readonly bytes: number[] = [];

  long(field: number, value: number | undefined) {
    if (!value) return;
    if (!Number.isSafeInteger(value)) throw new RangeError("protobuf varint out of range");
    this.#varint(field * 8);
    this.#varint(value);
  }

  bool(field: number, value: boolean | undefined) {
    this.long(field, value ? 1 : 0);
  }

  float(field: number, value: number | undefined) {
    if (!value) return;
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value, true);
    this.#varint(field * 8 + 5);
    for (let i = 0; i < 4; i++) this.bytes.push(view.getUint8(i));
  }

  string(field: number, value: string | undefined | null) {
    if (!value) return;
    this.nested(field, encoder.encode(value));
  }

  nested(field: number, value: Uint8Array) {
    this.#varint(field * 8 + 2);
    this.#varint(value.length);
    for (const byte of value) this.bytes.push(byte);
  }

  #varint(value: number) {
    // A negative long is a two's-complement 64-bit varint (ten bytes).
    let remaining = BigInt(value);
    if (remaining < 0n) remaining += 1n << 64n;
    while (remaining >= 128n) {
      this.bytes.push(Number(remaining & 127n) | 128);
      remaining >>= 7n;
    }
    this.bytes.push(Number(remaining));
  }

  finish() {
    return Uint8Array.from(this.bytes);
  }
}

interface RawField {
  wire: number;
  number: number;
  bytes: Uint8Array;
}

class Fields {
  readonly #fields = new Map<number, RawField[]>();

  constructor(data: Uint8Array) {
    let index = 0;
    let count = 0;
    const varint = () => {
      let value = 0n;
      for (let shift = 0n; shift < 10n; shift++) {
        if (index >= data.length) throw new Error("truncated protobuf varint");
        const byte = data[index++]!;
        if (shift === 9n && byte > 1) throw new Error("overflowing protobuf varint");
        value |= BigInt(byte & 127) << (shift * 7n);
        if ((byte & 128) === 0) {
          const signed = value >= 1n << 63n ? value - (1n << 64n) : value;
          return Number(signed);
        }
      }
      throw new Error("invalid protobuf varint");
    };
    while (index < data.length) {
      if (++count > MAX_FIELDS) throw new Error("too many protobuf fields");
      const tag = varint();
      const wire = tag & 7;
      const field = Math.floor(tag / 8);
      if (tag < 1 || tag > 0xffffffff || field === 0) throw new Error("invalid protobuf field tag");
      let raw: RawField;
      if (wire === 0) raw = { wire, number: varint(), bytes: EMPTY };
      else if (wire === 1) {
        if (index + 8 > data.length) throw new Error("truncated protobuf fixed64");
        raw = { wire, number: new DataView(data.buffer, data.byteOffset + index, 8).getFloat64(0, true), bytes: EMPTY };
        index += 8;
      } else if (wire === 2) {
        const length = varint();
        if (length < 0 || length > data.length - index) throw new Error("invalid protobuf field length");
        raw = { wire, number: 0, bytes: data.subarray(index, index + length) };
        index += length;
      } else if (wire === 5) {
        if (index + 4 > data.length) throw new Error("truncated protobuf fixed32");
        raw = { wire, number: new DataView(data.buffer, data.byteOffset + index, 4).getFloat32(0, true), bytes: EMPTY };
        index += 4;
      } else throw new Error(`unsupported protobuf wire type: ${wire}`);
      const list = this.#fields.get(field);
      if (list) list.push(raw);
      else this.#fields.set(field, [raw]);
    }
  }

  #last(id: number, wire: number): RawField | undefined {
    const field = this.#fields.get(id)?.at(-1);
    if (field && field.wire !== wire) throw new Error("invalid protobuf wire type");
    return field;
  }

  long(id: number) {
    const field = this.#last(id, 0);
    return field ? field.number : 0;
  }

  bool(id: number) {
    return this.long(id) !== 0;
  }

  float(id: number) {
    return this.#last(id, 5)?.number ?? 0;
  }

  bytes(id: number) {
    return this.#last(id, 2)?.bytes ?? EMPTY;
  }

  string(id: number) {
    return decoder.decode(this.bytes(id));
  }

  optionalString(id: number) {
    const value = this.string(id);
    return value === "" ? undefined : value;
  }

  strings(id: number) {
    return this.#byteFields(id).map((value) => decoder.decode(value));
  }

  repeated(id: number) {
    return this.#byteFields(id).map((value) => new Fields(value));
  }

  nested(id: number) {
    const fields = this.#byteFields(id);
    if (!fields.length) return undefined;
    const size = fields.reduce((total, field) => total + field.length, 0);
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const field of fields) {
      joined.set(field, offset);
      offset += field.length;
    }
    return new Fields(joined);
  }

  #byteFields(id: number) {
    const list = this.#fields.get(id) ?? [];
    for (const field of list) if (field.wire !== 2) throw new Error("invalid protobuf wire type");
    return list.map((field) => field.bytes);
  }
}

const EMPTY = new Uint8Array(0);

// ---- tracks and rooms -------------------------------------------------------

const encodeTrack = (track: TrackInfo) => {
  const writer = new Writer();
  writer.string(1, track.id);
  writer.string(2, track.title);
  writer.string(3, track.artist);
  writer.string(4, track.album);
  writer.long(5, track.duration);
  writer.string(6, track.thumbnail);
  writer.string(7, track.suggestedBy);
  return writer.finish();
};

const decodeTrack = (fields: Fields): TrackInfo => {
  const track: TrackInfo = { id: fields.string(1), title: fields.string(2), artist: fields.string(3), duration: fields.long(5) };
  const album = fields.optionalString(4);
  const thumbnail = fields.optionalString(6);
  const suggestedBy = fields.optionalString(7);
  if (album !== undefined) track.album = album;
  if (thumbnail !== undefined) track.thumbnail = thumbnail;
  if (suggestedBy !== undefined) track.suggestedBy = suggestedBy;
  return track;
};

const encodeUser = (user: UserInfo) => {
  const writer = new Writer();
  writer.string(1, user.userId);
  writer.string(2, user.username);
  writer.bool(3, user.isHost);
  writer.bool(4, user.isConnected);
  return writer.finish();
};

const decodeUser = (fields: Fields): UserInfo => ({
  userId: fields.string(1),
  username: fields.string(2),
  isHost: fields.bool(3),
  isConnected: fields.bool(4),
});

const encodeRoom = (room: RoomState) => {
  const writer = new Writer();
  writer.string(1, room.roomCode);
  writer.string(2, room.hostId);
  for (const user of room.users) writer.nested(3, encodeUser(user));
  if (room.currentTrack) writer.nested(4, encodeTrack(room.currentTrack));
  writer.bool(5, room.isPlaying);
  writer.long(6, room.position);
  writer.long(7, room.lastUpdate);
  writer.float(8, room.volume);
  for (const track of room.queue) writer.nested(9, encodeTrack(track));
  writer.long(10, room.revision);
  writer.string(11, room.queueTitle);
  return writer.finish();
};

const decodeRoom = (fields: Fields): RoomState => {
  const room: RoomState = {
    roomCode: fields.string(1),
    hostId: fields.string(2),
    users: fields.repeated(3).map(decodeUser),
    isPlaying: fields.bool(5),
    position: fields.long(6),
    lastUpdate: fields.long(7),
    volume: fields.float(8),
    queue: fields.repeated(9).map(decodeTrack),
    revision: fields.long(10),
  };
  const current = fields.nested(4);
  const queueTitle = fields.optionalString(11);
  if (current) room.currentTrack = decodeTrack(current);
  if (queueTitle !== undefined) room.queueTitle = queueTitle;
  return room;
};

/** The server checks this hash to spot a guest whose queue/current track diverged. */
export function roomStateHash(currentTrackId: string | null | undefined, queue: readonly TrackInfo[]): number {
  let crc = 0xffffffff;
  const update = (text: string) => {
    for (const byte of encoder.encode(text)) {
      crc = (crc ^ byte) >>> 0;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? ((crc >>> 1) ^ 0xedb88320) >>> 0 : crc >>> 1;
    }
  };
  if (currentTrackId) update(currentTrackId);
  update("\n");
  for (const track of queue) {
    update(track.id);
    update("\n");
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---- payloads ---------------------------------------------------------------

function encodePlaybackAction(payload: PlaybackActionPayload) {
  const writer = new Writer();
  writer.string(1, payload.action);
  writer.string(2, payload.trackId);
  writer.long(3, payload.position ?? 0);
  if (payload.trackInfo) writer.nested(4, encodeTrack(payload.trackInfo));
  writer.bool(5, payload.insertNext === true);
  for (const track of payload.queue ?? []) writer.nested(6, encodeTrack(track));
  writer.string(7, payload.queueTitle);
  writer.float(8, payload.volume ?? 1);
  writer.long(9, payload.serverTime ?? 0);
  writer.long(10, payload.revision ?? 0);
  writer.long(11, payload.capturedAtServerTime ?? 0);
  writer.bool(12, payload.replaceQueue ?? false);
  writer.string(13, payload.originUserId);
  writer.long(14, payload.hostSequence ?? 0);
  return writer.finish();
}

function decodePlaybackAction(fields: Fields): PlaybackActionPayload {
  // position, queue and volume are meaningful at zero/empty: a paused seek to
  // 0, an empty queue replacement and muting all travel as protobuf defaults.
  // Keeping them absent here would make the guest keep its previous state.
  const action: PlaybackActionPayload = {
    action: fields.string(1),
    position: fields.long(3),
    queue: fields.repeated(6).map(decodeTrack),
    volume: fields.float(8),
    revision: fields.long(10),
    replaceQueue: fields.bool(12),
    hostSequence: fields.long(14),
  };
  const trackId = fields.optionalString(2);
  const info = fields.nested(4);
  const insertNext = fields.bool(5);
  const queueTitle = fields.optionalString(7);
  const serverTime = fields.long(9);
  const capturedAtServerTime = fields.long(11);
  const originUserId = fields.optionalString(13);
  if (trackId !== undefined) action.trackId = trackId;
  if (info) action.trackInfo = decodeTrack(info);
  if (insertNext) action.insertNext = true;
  if (queueTitle !== undefined) action.queueTitle = queueTitle;
  if (serverTime) action.serverTime = serverTime;
  if (capturedAtServerTime) action.capturedAtServerTime = capturedAtServerTime;
  if (originUserId !== undefined) action.originUserId = originUserId;
  return action;
}

function encodePayload(type: MessageType, payload: unknown): Uint8Array {
  const writer = new Writer();
  switch (type) {
    case MESSAGE.CREATE_ROOM:
      writer.string(1, (payload as PayloadMap["create_room"]).username);
      break;
    case MESSAGE.JOIN_ROOM: {
      const join = payload as PayloadMap["join_room"];
      writer.string(1, join.roomCode);
      writer.string(2, join.username);
      break;
    }
    case MESSAGE.APPROVE_JOIN:
      writer.string(1, (payload as PayloadMap["approve_join"]).userId);
      break;
    case MESSAGE.REJECT_JOIN: {
      const reject = payload as PayloadMap["reject_join"];
      writer.string(1, reject.userId);
      writer.string(2, reject.reason);
      break;
    }
    case MESSAGE.PLAYBACK_ACTION:
    case MESSAGE.SYNC_PLAYBACK:
      return encodePlaybackAction(payload as PlaybackActionPayload);
    case MESSAGE.BUFFER_READY: {
      const ready = payload as PayloadMap["buffer_ready"];
      writer.string(1, ready.trackId);
      writer.long(2, ready.trackRevision ?? 0);
      break;
    }
    case MESSAGE.KICK_USER: {
      const kick = payload as PayloadMap["kick_user"];
      writer.string(1, kick.userId);
      writer.string(2, kick.reason);
      break;
    }
    case MESSAGE.TRANSFER_HOST:
      writer.string(1, (payload as PayloadMap["transfer_host"]).newHostId);
      break;
    case MESSAGE.PING: {
      const ping = payload as PingPayload;
      writer.long(1, ping.clientTime);
      writer.long(2, ping.sequence);
      writer.bool(3, ping.hasPosition ?? false);
      writer.string(4, ping.trackId);
      writer.long(5, ping.position ?? 0);
      writer.long(6, ping.positionCapturedAtServerTime ?? 0);
      writer.bool(7, ping.hasStateHash ?? false);
      writer.long(8, ping.stateHash ?? 0);
      break;
    }
    case MESSAGE.RECONNECT:
      writer.string(1, (payload as PayloadMap["reconnect"]).sessionToken);
      break;
    case MESSAGE.SUGGEST_TRACK:
      writer.nested(1, encodeTrack((payload as PayloadMap["suggest_track"]).trackInfo));
      break;
    case MESSAGE.APPROVE_SUGGESTION:
      writer.string(1, (payload as PayloadMap["approve_suggestion"]).suggestionId);
      break;
    case MESSAGE.REJECT_SUGGESTION: {
      const reject = payload as PayloadMap["reject_suggestion"];
      writer.string(1, reject.suggestionId);
      writer.string(2, reject.reason);
      break;
    }
    case MESSAGE.CLIENT_CAPABILITIES: {
      const caps = payload as ClientCapabilities;
      writer.bool(1, caps.supportsProtobuf);
      writer.bool(2, caps.supportsCompression);
      writer.string(3, caps.clientVersion);
      for (const feature of caps.features) writer.string(4, feature);
      break;
    }
    case MESSAGE.SERVER_CAPABILITIES: {
      const caps = payload as ServerCapabilities;
      writer.bool(1, caps.supportsProtobuf);
      writer.bool(2, caps.supportsCompression);
      writer.string(3, caps.serverVersion);
      for (const feature of caps.features) writer.string(4, feature);
      writer.bool(5, caps.canHost);
      break;
    }
    case MESSAGE.SERVER_RESTARTING: {
      const restart = payload as PayloadMap["server_restarting"];
      writer.long(1, restart.etaMs);
      writer.string(2, restart.reason);
      break;
    }
    case MESSAGE.SUGGESTION_SUBMITTED: {
      const submitted = payload as PayloadMap["suggestion_submitted"];
      writer.string(1, submitted.suggestionId);
      writer.nested(2, encodeTrack(submitted.trackInfo));
      break;
    }
    case MESSAGE.ROOM_CREATED: {
      const created = payload as PayloadMap["room_created"];
      writer.string(1, created.roomCode);
      writer.string(2, created.userId);
      writer.string(3, created.sessionToken);
      break;
    }
    case MESSAGE.JOIN_APPROVED: {
      const approved = payload as PayloadMap["join_approved"];
      writer.string(1, approved.roomCode);
      writer.string(2, approved.userId);
      writer.string(3, approved.sessionToken);
      writer.nested(4, encodeRoom(approved.state));
      break;
    }
    case MESSAGE.JOIN_REJECTED:
      writer.string(1, (payload as PayloadMap["join_rejected"]).reason);
      break;
    case MESSAGE.JOIN_REQUEST:
    case MESSAGE.USER_JOINED:
    case MESSAGE.USER_LEFT:
    case MESSAGE.USER_RECONNECTED:
    case MESSAGE.USER_DISCONNECTED: {
      const user = payload as { userId: string; username: string };
      writer.string(1, user.userId);
      writer.string(2, user.username);
      break;
    }
    case MESSAGE.BUFFER_WAIT: {
      const wait = payload as PayloadMap["buffer_wait"];
      writer.string(1, wait.trackId);
      for (const id of wait.waitingFor) writer.nested(2, encoder.encode(id));
      break;
    }
    case MESSAGE.BUFFER_COMPLETE:
      writer.string(1, (payload as PayloadMap["buffer_complete"]).trackId);
      break;
    case MESSAGE.ERROR: {
      const error = payload as PayloadMap["error"];
      writer.string(1, error.code);
      writer.string(2, error.message);
      break;
    }
    case MESSAGE.PONG: {
      const pong = payload as PongPayload;
      writer.long(1, pong.clientTime);
      writer.long(2, pong.serverReceiveTime);
      writer.long(3, pong.serverSendTime);
      writer.long(4, pong.sequence);
      writer.bool(5, pong.driftValid);
      writer.long(6, pong.driftMs);
      writer.bool(7, pong.stateMismatch);
      break;
    }
    case MESSAGE.HOST_CHANGED: {
      const host = payload as PayloadMap["host_changed"];
      writer.string(1, host.newHostId);
      writer.string(2, host.newHostName);
      break;
    }
    case MESSAGE.KICKED:
      writer.string(1, (payload as PayloadMap["kicked"]).reason);
      break;
    case MESSAGE.SYNC_STATE: {
      const state = payload as SyncStatePayload;
      if (state.currentTrack) writer.nested(1, encodeTrack(state.currentTrack));
      writer.bool(2, state.isPlaying);
      writer.long(3, state.position);
      writer.long(4, state.lastUpdate);
      for (const track of state.queue ?? []) writer.nested(5, encodeTrack(track));
      writer.float(6, state.volume ?? 0);
      writer.long(7, state.revision ?? 0);
      writer.string(8, state.queueTitle);
      break;
    }
    case MESSAGE.RECONNECTED: {
      const reconnected = payload as PayloadMap["reconnected"];
      writer.string(1, reconnected.roomCode);
      writer.string(2, reconnected.userId);
      writer.nested(3, encodeRoom(reconnected.state));
      writer.bool(4, reconnected.isHost);
      break;
    }
    case MESSAGE.SUGGESTION_RECEIVED: {
      const received = payload as PayloadMap["suggestion_received"];
      writer.string(1, received.suggestionId);
      writer.string(2, received.fromUserId);
      writer.string(3, received.fromUsername);
      writer.nested(4, encodeTrack(received.trackInfo));
      break;
    }
    case MESSAGE.SUGGESTION_APPROVED: {
      const approved = payload as PayloadMap["suggestion_approved"];
      writer.string(1, approved.suggestionId);
      writer.nested(2, encodeTrack(approved.trackInfo));
      break;
    }
    case MESSAGE.SUGGESTION_REJECTED: {
      const rejected = payload as PayloadMap["suggestion_rejected"];
      writer.string(1, rejected.suggestionId);
      writer.string(2, rejected.reason);
      break;
    }
    case MESSAGE.LEAVE_ROOM:
    case MESSAGE.REQUEST_SYNC:
    case MESSAGE.ACK:
      break;
    default:
      throw new Error(`unsupported Listen Together message type: ${String(type)}`);
  }
  return writer.finish();
}

function decodePayload(type: MessageType, payload: Uint8Array): unknown {
  const fields = new Fields(payload);
  switch (type) {
    case MESSAGE.CREATE_ROOM:
      return { username: fields.string(1) };
    case MESSAGE.JOIN_ROOM:
      return { roomCode: fields.string(1), username: fields.string(2) };
    case MESSAGE.APPROVE_JOIN:
      return { userId: fields.string(1) };
    case MESSAGE.REJECT_JOIN:
      return { userId: fields.string(1), reason: fields.optionalString(2) };
    case MESSAGE.PLAYBACK_ACTION:
    case MESSAGE.SYNC_PLAYBACK:
      return decodePlaybackAction(fields);
    case MESSAGE.BUFFER_READY:
      return { trackId: fields.string(1), trackRevision: fields.long(2) };
    case MESSAGE.KICK_USER:
      return { userId: fields.string(1), reason: fields.optionalString(2) };
    case MESSAGE.TRANSFER_HOST:
      return { newHostId: fields.string(1) };
    case MESSAGE.PING:
      return {
        clientTime: fields.long(1),
        sequence: fields.long(2),
        hasPosition: fields.bool(3),
        trackId: fields.optionalString(4),
        position: fields.long(5),
        positionCapturedAtServerTime: fields.long(6),
        hasStateHash: fields.bool(7),
        stateHash: fields.long(8),
      };
    case MESSAGE.RECONNECT:
      return { sessionToken: fields.string(1) };
    case MESSAGE.SUGGEST_TRACK:
      return { trackInfo: decodeTrack(fields.nested(1) ?? new Fields(EMPTY)) };
    case MESSAGE.APPROVE_SUGGESTION:
      return { suggestionId: fields.string(1) };
    case MESSAGE.REJECT_SUGGESTION:
      return { suggestionId: fields.string(1), reason: fields.optionalString(2) };
    case MESSAGE.CLIENT_CAPABILITIES:
      return {
        supportsProtobuf: fields.bool(1),
        supportsCompression: fields.bool(2),
        clientVersion: fields.string(3),
        features: fields.strings(4),
      };
    case MESSAGE.SERVER_CAPABILITIES:
      return {
        supportsProtobuf: fields.bool(1),
        supportsCompression: fields.bool(2),
        serverVersion: fields.string(3),
        features: fields.strings(4),
        canHost: fields.bool(5),
      };
    case MESSAGE.SERVER_RESTARTING:
      return { etaMs: fields.long(1), reason: fields.optionalString(2) };
    case MESSAGE.SUGGESTION_SUBMITTED:
      return { suggestionId: fields.string(1), trackInfo: decodeTrack(fields.nested(2) ?? new Fields(EMPTY)) };
    case MESSAGE.ROOM_CREATED: {
      const created = { roomCode: fields.string(1), userId: fields.string(2), sessionToken: fields.string(3) };
      if (!created.roomCode || !created.userId || !created.sessionToken) throw new Error("missing room identifiers");
      return created;
    }
    case MESSAGE.JOIN_APPROVED: {
      const approved = {
        roomCode: fields.string(1),
        userId: fields.string(2),
        sessionToken: fields.string(3),
        state: decodeRoom(fields.nested(4) ?? new Fields(EMPTY)),
      };
      if (!approved.sessionToken) throw new Error("missing room session token");
      validateRoomResponse(approved.roomCode, approved.userId, approved.state);
      return approved;
    }
    case MESSAGE.JOIN_REJECTED:
      return { reason: fields.string(1) };
    case MESSAGE.JOIN_REQUEST:
    case MESSAGE.USER_JOINED:
    case MESSAGE.USER_LEFT:
    case MESSAGE.USER_RECONNECTED:
    case MESSAGE.USER_DISCONNECTED:
      return { userId: fields.string(1), username: fields.string(2) };
    case MESSAGE.BUFFER_WAIT:
      return { trackId: fields.string(1), waitingFor: fields.strings(2) };
    case MESSAGE.BUFFER_COMPLETE:
      return { trackId: fields.string(1) };
    case MESSAGE.ERROR:
      return { code: fields.string(1), message: fields.string(2) };
    case MESSAGE.PONG:
      return {
        clientTime: fields.long(1),
        serverReceiveTime: fields.long(2),
        serverSendTime: fields.long(3),
        sequence: fields.long(4),
        driftValid: fields.bool(5),
        driftMs: fields.long(6),
        stateMismatch: fields.bool(7),
      };
    case MESSAGE.HOST_CHANGED:
      return { newHostId: fields.string(1), newHostName: fields.string(2) };
    case MESSAGE.KICKED:
      return { reason: fields.string(1) };
    case MESSAGE.SYNC_STATE:
      return {
        currentTrack: fields.nested(1) ? decodeTrack(fields.nested(1)!) : null,
        isPlaying: fields.bool(2),
        position: fields.long(3),
        lastUpdate: fields.long(4),
        queue: fields.repeated(5).map(decodeTrack),
        volume: fields.float(6),
        revision: fields.long(7),
        ...(fields.optionalString(8) !== undefined ? { queueTitle: fields.optionalString(8) } : {}),
      };
    case MESSAGE.RECONNECTED: {
      const reconnected = {
        roomCode: fields.string(1),
        userId: fields.string(2),
        state: decodeRoom(fields.nested(3) ?? new Fields(EMPTY)),
        isHost: fields.bool(4),
      };
      validateRoomResponse(reconnected.roomCode, reconnected.userId, reconnected.state);
      return reconnected;
    }
    case MESSAGE.SUGGESTION_RECEIVED:
      return {
        suggestionId: fields.string(1),
        fromUserId: fields.string(2),
        fromUsername: fields.string(3),
        trackInfo: decodeTrack(fields.nested(4) ?? new Fields(EMPTY)),
      };
    case MESSAGE.SUGGESTION_APPROVED:
      return { suggestionId: fields.string(1), trackInfo: decodeTrack(fields.nested(2) ?? new Fields(EMPTY)) };
    case MESSAGE.SUGGESTION_REJECTED:
      return { suggestionId: fields.string(1), reason: fields.optionalString(2) };
    case MESSAGE.LEAVE_ROOM:
    case MESSAGE.REQUEST_SYNC:
    case MESSAGE.ACK:
      return null;
  }
}

export function validateRoomResponse(roomCode: string, userId: string, state: RoomState) {
  if (!roomCode || !userId || !state.hostId) throw new Error("missing room identifiers");
  if (state.roomCode !== roomCode) throw new Error("room state does not match the response");
}

/** One outgoing envelope: the payloadless messages omit field 2. */
export function encodeMessage<K extends MessageType>(type: K, payload: PayloadMap[K], requestId = 0): Uint8Array {
  return encodeEnvelope(type, payloadBytes(type, payload), requestId, false);
}

function payloadBytes(type: MessageType, payload: unknown) {
  const bytes = payload == null ? EMPTY : encodePayload(type, payload);
  if (bytes.length > MAX_PAYLOAD_BYTES) throw new Error("Listen Together payload exceeds the size limit");
  return bytes;
}

export function encodeFrame<K extends MessageType>(type: K, payload: PayloadMap[K], requestId: number, gzip: boolean) {
  const bytes = payloadBytes(type, payload);
  if (gzip && bytes.length > 100 && typeof CompressionStream !== "undefined") {
    const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Response(stream)
      .arrayBuffer()
      .then((compressed) =>
        compressed.byteLength < bytes.length
          ? encodeEnvelope(type, new Uint8Array(compressed), requestId, true)
          : encodeEnvelope(type, bytes, requestId, false),
      );
  }
  return encodeEnvelope(type, bytes, requestId, false);
}

function encodeEnvelope(type: MessageType, bytes: Uint8Array, requestId: number, compressed: boolean) {
  const writer = new Writer();
  writer.string(1, type);
  if (bytes.length) writer.nested(2, bytes);
  writer.bool(3, compressed);
  writer.long(4, requestId);
  const envelope = writer.finish();
  if (envelope.length > MAX_ENVELOPE_BYTES) throw new Error("Listen Together envelope exceeds the size limit");
  return envelope;
}

/** Splits an incoming frame into its message type and raw payload. */
export function decodeEnvelope(data: Uint8Array): Envelope {
  if (data.length > MAX_ENVELOPE_BYTES) throw new Error("Listen Together envelope exceeds the size limit");
  const fields = new Fields(data);
  const type = fields.string(1) as MessageType;
  if (!KNOWN.has(type)) throw new Error(`unsupported Listen Together message type: ${type}`);
  const payload = fields.bytes(2);
  if (payload.length > MAX_PAYLOAD_BYTES) throw new Error("Listen Together payload exceeds the size limit");
  return { type, payload, compressed: fields.bool(3), requestId: fields.long(4) };
}

function decodedEnvelope(envelope: Envelope): { type: MessageType; payload: unknown; requestId: number } {
  return { type: envelope.type, payload: decodePayload(envelope.type, envelope.payload), requestId: envelope.requestId };
}

export function decodeMessage(data: Uint8Array): { type: MessageType; payload: unknown; requestId: number } {
  const envelope = decodeEnvelope(data);
  if (envelope.compressed) throw new Error("use decodeFrame for compressed Listen Together payloads");
  return decodedEnvelope(envelope);
}

async function decompressPayload(data: Uint8Array, limit: number): Promise<Uint8Array> {
  const source = new Blob([new Uint8Array(data)]).stream();
  const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read().catch((cause: unknown) => {
      throw new Error("Invalid compressed Listen Together payload", { cause });
    });
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("Compressed Listen Together payload exceeds the size limit");
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0]!;
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * Decodes any incoming frame: plain envelopes synchronously, gzip payloads
 * asynchronously through the browser's bounded DecompressionStream.
 */
export function decodeFrame(bytes: Uint8Array): ReturnType<typeof decodeMessage> | Promise<ReturnType<typeof decodeMessage>> {
  const envelope = decodeEnvelope(bytes);
  if (!envelope.compressed) return decodedEnvelope(envelope);
  return decompressPayload(envelope.payload, MAX_PAYLOAD_BYTES).then((payload) => decodedEnvelope({ ...envelope, payload }));
}

export const listenTogetherCodec = { encode: encodeMessage, decode: decodeMessage, decodeFrame, decodeEnvelope };
