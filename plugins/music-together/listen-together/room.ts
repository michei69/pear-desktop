// A Listen Together room session over the metroserver WebSocket. The server
// mediates the room: it relays host playback/queue updates to guests and guest
// actions back to the host. See protocol.ts for the wire format.

import {
  MESSAGE,
  PROTOCOL_FEATURES,
  type MessageType,
  type PayloadMap,
  type PlaybackActionPayload,
  type RoomState,
  type ServerCapabilities,
  type SyncStatePayload,
  type UserInfo,
  decodeMessage,
  encodeMessage,
} from "./protocol.ts";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

/** Metrolist's public room server. */
export const DEFAULT_SERVER_URL = "wss://metroserverx.meowery.eu/ws";
/** Advertised to the room server; guests only use it for display. */
export const CLIENT_VERSION = "4.0.0";

const CAPABILITY_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/** The parts of the browser WebSocket the session uses (a fake one in tests). */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: never) => void): void;
}

export type SocketFactory = (url: string) => WebSocketLike;

export interface RoomEvents {
  state(state: ConnectionState): void;
  /** The server's view of the room, on join/reconnect. */
  room(state: RoomState): void;
  /** A guest is waiting for the host's decision. */
  joinRequest(request: { userId: string; username: string }): void;
  joinRejected(reason: string): void;
  /** Playback published by the host (from = "host") or an action a guest sent (from = "guest"). */
  playback(action: PlaybackActionPayload, from: "host" | "guest"): void;
  /** A full state snapshot, as sent to a joining or reconnecting guest. */
  sync(state: SyncStatePayload): void;
  members(users: UserInfo[]): void;
  kicked(reason: string): void;
  hostChanged(newHostId: string, newHostName: string): void;
  serverRestarting(etaMs: number, reason: string | undefined): void;
  error(error: { code: string; message: string }): void;
}

export interface RoomOptions {
  serverUrl: string;
  clientVersion: string;
  createSocket?: SocketFactory;
  events?: Partial<RoomEvents>;
  /** 0 disables the keep-alive ping (tests). */
  pingIntervalMs?: number;
  reconnectBaseMs?: number;
}

interface Waiter<T> {
  resolve(value: T): void;
  reject(error: Error): void;
}

export class ListenTogetherRoom {
  #options: RoomOptions;
  #events: Partial<RoomEvents>;
  #socket: WebSocketLike | undefined;
  #state: ConnectionState = "disconnected";
  #capabilities: ServerCapabilities | undefined;
  #room: RoomState | undefined;
  #users: UserInfo[] = [];
  #userId: string | undefined;
  #roomCode: string | undefined;
  #sessionToken: string | undefined;
  #host = false;
  /** The user closed the session: no reconnect, no further events. */
  #closed = false;
  #negotiated = false;
  #handshake: { resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined;
  #createWaiter: Waiter<{ roomCode: string; userId: string; sessionToken: string }> | undefined;
  #joinWaiter: Waiter<RoomState> | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempt = 0;
  #pingTimer: ReturnType<typeof setInterval> | undefined;
  #pingSequence = 0;
  #clockOffset = 0;

  constructor(options: RoomOptions) {
    this.#options = options;
    this.#events = options.events ?? {};
  }

  get state() {
    return this.#state;
  }

  get room() {
    return this.#room;
  }

  get users() {
    return this.#users;
  }

  get userId() {
    return this.#userId;
  }

  get roomCode() {
    return this.#roomCode;
  }

  get isHost() {
    return this.#host;
  }

  get serverFeatures() {
    return this.#capabilities?.features ?? [];
  }

  /** Server time minus local time, in milliseconds. */
  get clockOffset() {
    return this.#clockOffset;
  }

  /** Connects and negotiates the protocol. Reconnecting with a session token restores the room. */
  connect(): Promise<void> {
    if (this.#state === "connected" || this.#state === "connecting") return Promise.resolve();
    this.#closed = false;
    this.#state = this.#reconnectAttempt > 0 ? "reconnecting" : "connecting";
    this.#emit("state", this.#state);

    return new Promise<void>((resolve, reject) => {
      let socket: WebSocketLike;
      try {
        socket = this.#openSocket();
      } catch (error) {
        this.#state = "error";
        this.#emit("state", this.#state);
        reject(error);
        return;
      }
      this.#socket = socket;
      this.#negotiated = false;
      const timer = setTimeout(
        () => this.#failHandshake(socket, reject, new Error("capability negotiation timed out")),
        CAPABILITY_TIMEOUT_MS,
      );
      this.#handshake = {
        resolve: () => {
          clearTimeout(timer);
          this.#handshake = undefined;
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          this.#handshake = undefined;
          reject(error);
        },
        timer,
      };

      socket.addEventListener("open", () => {
        this.#send(MESSAGE.CLIENT_CAPABILITIES, {
          supportsProtobuf: true,
          // Gzip is not enabled: the codec refuses compressed payloads.
          supportsCompression: false,
          clientVersion: this.#options.clientVersion,
          features: PROTOCOL_FEATURES,
        });
      });
      socket.addEventListener("message", (event: never) => this.#receive(event));
      socket.addEventListener("close", () => this.#disconnected());
      socket.addEventListener("error", () => {
        // A close event follows; reconnection is handled there.
      });
    });
  }

  async createRoom(username: string) {
    await this.connect();
    return new Promise<{ roomCode: string; userId: string; sessionToken: string }>((resolve, reject) => {
      this.#createWaiter = { resolve, reject };
      if (!this.#send(MESSAGE.CREATE_ROOM, { username })) {
        this.#createWaiter = undefined;
        reject(new Error("not connected to the server"));
      }
    });
  }

  async joinRoom(roomCode: string, username: string) {
    await this.connect();
    return new Promise<RoomState>((resolve, reject) => {
      this.#joinWaiter = { resolve, reject };
      if (!this.#send(MESSAGE.JOIN_ROOM, { roomCode, username })) {
        this.#joinWaiter = undefined;
        reject(new Error("not connected to the server"));
      }
    });
  }

  approveJoin(userId: string) {
    this.#send(MESSAGE.APPROVE_JOIN, { userId });
  }

  rejectJoin(userId: string, reason?: string) {
    this.#send(MESSAGE.REJECT_JOIN, { userId, reason });
  }

  kickUser(userId: string, reason?: string) {
    this.#send(MESSAGE.KICK_USER, { userId, reason });
  }

  requestSync() {
    this.#send(MESSAGE.REQUEST_SYNC, null);
  }

  bufferReady(trackId: string, trackRevision = 0) {
    this.#send(MESSAGE.BUFFER_READY, { trackId, trackRevision });
  }

  /** Host -> everyone: a playback/queue update. The server relays it as SYNC_PLAYBACK. */
  hostPublish(action: PlaybackActionPayload) {
    this.#send(MESSAGE.PLAYBACK_ACTION, action);
  }

  /** Guest -> host: a playback/queue request. */
  guestAction(action: PlaybackActionPayload) {
    this.#send(MESSAGE.PLAYBACK_ACTION, action);
  }

  leaveRoom() {
    if (this.#sessionToken) this.#send(MESSAGE.LEAVE_ROOM, null);
    this.close();
  }

  /** Ends the session locally; no reconnect and no further events. */
  close() {
    this.#closed = true;
    this.#stopTimers();
    const socket = this.#socket;
    this.#socket = undefined;
    this.#negotiated = false;
    this.#state = "disconnected";
    this.#emit("state", this.#state);
    this.#rejectPending(new Error("the room was closed"));
    try {
      socket?.close();
    } catch {
      // Already gone.
    }
  }

  // ---- internals -----------------------------------------------------------

  #openSocket(): WebSocketLike {
    const socket = this.#options.createSocket
      ? this.#options.createSocket(this.#options.serverUrl)
      : (() => {
          const Ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
          if (!Ctor) throw new Error("WebSocket is not available");
          return new Ctor(this.#options.serverUrl);
        })();
    // Browsers default to Blob frames; the codec reads binary messages as ArrayBuffer.
    socket.binaryType = "arraybuffer";
    return socket;
  }

  #receive(event: never) {
    const data = (event as MessageEvent).data;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    let message: { type: MessageType; payload: unknown; requestId: number };
    try {
      message = decodeMessage(bytes);
    } catch {
      return; // A frame we cannot read is ignored, as the Kotlin client does for malformed traffic.
    }

    if (!this.#negotiated) {
      if (message.type !== MESSAGE.SERVER_CAPABILITIES) return;
      const capabilities = message.payload as ServerCapabilities;
      if (!capabilities.supportsProtobuf) {
        this.#failHandshake(this.#socket, this.#handshake?.reject ?? (() => {}), new Error("server protocol is incompatible"));
        this.#socket?.close();
        return;
      }
      this.#capabilities = capabilities;
      this.#negotiated = true;
      this.#state = "connected";
      this.#emit("state", this.#state);
      this.#handshake?.resolve();
      this.#startPing();
      if (this.#sessionToken) this.#send(MESSAGE.RECONNECT, { sessionToken: this.#sessionToken });
      return;
    }
    this.#dispatch(message.type, message.payload);
  }

  #dispatch(type: MessageType, payload: unknown) {
    switch (type) {
      case MESSAGE.ROOM_CREATED: {
        const created = payload as PayloadMap["room_created"];
        this.#userId = created.userId;
        this.#roomCode = created.roomCode;
        this.#sessionToken = created.sessionToken;
        this.#host = true;
        this.#reconnectAttempt = 0;
        this.#createWaiter?.resolve(created);
        this.#createWaiter = undefined;
        return;
      }
      case MESSAGE.JOIN_APPROVED: {
        const approved = payload as PayloadMap["join_approved"];
        this.#userId = approved.userId;
        this.#roomCode = approved.roomCode;
        this.#sessionToken = approved.sessionToken;
        this.#host = false;
        this.#reconnectAttempt = 0;
        this.#applyRoom(approved.state);
        this.#joinWaiter?.resolve(approved.state);
        this.#joinWaiter = undefined;
        return;
      }
      case MESSAGE.JOIN_REJECTED: {
        const rejected = payload as PayloadMap["join_rejected"];
        this.#joinWaiter?.reject(new Error(rejected.reason || "the host rejected the request"));
        this.#joinWaiter = undefined;
        this.#emit("joinRejected", rejected.reason);
        return;
      }
      case MESSAGE.JOIN_REQUEST: {
        const request = payload as PayloadMap["join_request"];
        this.#emit("joinRequest", request);
        return;
      }
      case MESSAGE.USER_JOINED: {
        const joined = payload as PayloadMap["user_joined"];
        this.#upsertUser({ userId: joined.userId, username: joined.username, isHost: false, isConnected: true });
        return;
      }
      case MESSAGE.USER_LEFT: {
        const left = payload as PayloadMap["user_left"];
        this.#users = this.#users.filter((user) => user.userId !== left.userId);
        this.#emit("members", this.#users);
        return;
      }
      case MESSAGE.USER_RECONNECTED: {
        const reconnected = payload as PayloadMap["user_reconnected"];
        this.#upsertUser({ userId: reconnected.userId, username: reconnected.username, isHost: false, isConnected: true });
        return;
      }
      case MESSAGE.USER_DISCONNECTED: {
        const gone = payload as PayloadMap["user_disconnected"];
        this.#users = this.#users.map((user) => (user.userId === gone.userId ? { ...user, isConnected: false } : user));
        this.#emit("members", this.#users);
        return;
      }
      case MESSAGE.SYNC_PLAYBACK: {
        this.#emit("playback", payload as PlaybackActionPayload, "host");
        return;
      }
      case MESSAGE.PLAYBACK_ACTION: {
        this.#emit("playback", payload as PlaybackActionPayload, "guest");
        return;
      }
      case MESSAGE.SYNC_STATE: {
        this.#emit("sync", payload as SyncStatePayload);
        return;
      }
      case MESSAGE.PONG: {
        const pong = payload as PayloadMap["pong"];
        this.#clockOffset = Math.round((pong.serverReceiveTime + pong.serverSendTime) / 2 - pong.clientTime);
        return;
      }
      case MESSAGE.KICKED: {
        const kicked = payload as PayloadMap["kicked"];
        this.#emit("kicked", kicked.reason);
        this.close();
        return;
      }
      case MESSAGE.HOST_CHANGED: {
        const changed = payload as PayloadMap["host_changed"];
        this.#host = changed.newHostId === this.#userId;
        this.#users = this.#users.map((user) => ({ ...user, isHost: user.userId === changed.newHostId }));
        if (!this.#users.some((user) => user.userId === changed.newHostId)) {
          this.#users.push({
            userId: changed.newHostId,
            username: changed.newHostName,
            isHost: true,
            isConnected: true,
          });
        }
        this.#emit("members", this.#users);
        this.#emit("hostChanged", changed.newHostId, changed.newHostName);
        return;
      }
      case MESSAGE.SERVER_RESTARTING: {
        const restarting = payload as PayloadMap["server_restarting"];
        this.#emit("serverRestarting", restarting.etaMs, restarting.reason);
        return;
      }
      case MESSAGE.ERROR: {
        const error = payload as PayloadMap["error"];
        this.#emit("error", error);
        // A room that does not exist (or a refused round trip) must fail the
        // pending create/join now, not after the caller's timeout.
        const failure = new Error(error.message || error.code);
        this.#createWaiter?.reject(failure);
        this.#createWaiter = undefined;
        this.#joinWaiter?.reject(failure);
        this.#joinWaiter = undefined;
        return;
      }
      case MESSAGE.RECONNECTED: {
        const reconnected = payload as PayloadMap["reconnected"];
        this.#userId = reconnected.userId;
        this.#roomCode = reconnected.roomCode;
        this.#host = reconnected.isHost;
        this.#reconnectAttempt = 0;
        this.#applyRoom(reconnected.state);
        return;
      }
      default:
        return;
    }
  }

  #applyRoom(state: RoomState) {
    this.#room = state;
    this.#users = state.users;
    this.#emit("room", state);
    this.#emit("members", this.#users);
  }

  #upsertUser(user: UserInfo) {
    const index = this.#users.findIndex((entry) => entry.userId === user.userId);
    this.#users = index >= 0 ? this.#users.map((entry, i) => (i === index ? user : entry)) : [...this.#users, user];
    this.#emit("members", this.#users);
  }

  #send(type: MessageType, payload: unknown) {
    const socket = this.#socket;
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(encodeMessage(type, payload as never));
      return true;
    } catch {
      return false;
    }
  }

  #failHandshake(socket: WebSocketLike | undefined, reject: (error: Error) => void, error: Error) {
    this.#state = "error";
    this.#emit("state", this.#state);
    reject(error);
    try {
      socket?.close();
    } catch {
      // Already gone.
    }
  }

  #disconnected() {
    this.#stopPing();
    this.#socket = undefined;
    this.#negotiated = false;
    this.#handshake?.reject(new Error("the connection closed during negotiation"));
    this.#handshake = undefined;
    if (this.#closed) return;
    this.#rejectPending(new Error("the connection closed"));
    if (!this.#sessionToken) {
      this.#state = "disconnected";
      this.#emit("state", this.#state);
      return;
    }
    this.#state = "reconnecting";
    this.#emit("state", this.#state);
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    clearTimeout(this.#reconnectTimer);
    const base = this.#options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    const delay = Math.min(base * 2 ** this.#reconnectAttempt, RECONNECT_MAX_MS);
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.connect().catch(() => this.#scheduleReconnect());
    }, delay);
  }

  #rejectPending(error: Error) {
    this.#createWaiter?.reject(error);
    this.#createWaiter = undefined;
    this.#joinWaiter?.reject(error);
    this.#joinWaiter = undefined;
  }

  #startPing() {
    this.#stopPing();
    const interval = this.#options.pingIntervalMs ?? PING_INTERVAL_MS;
    if (!interval) return;
    this.#pingTimer = setInterval(() => {
      this.#send(MESSAGE.PING, {
        clientTime: Date.now(),
        sequence: ++this.#pingSequence,
      });
    }, interval);
  }

  #stopPing() {
    if (this.#pingTimer !== undefined) clearInterval(this.#pingTimer);
    this.#pingTimer = undefined;
  }

  #stopTimers() {
    this.#stopPing();
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#handshake?.reject(new Error("the room was closed"));
    this.#handshake = undefined;
  }

  #emit<K extends keyof RoomEvents>(event: K, ...args: Parameters<RoomEvents[K]>) {
    const listener = this.#events[event] as ((...values: Parameters<RoomEvents[K]>) => void) | undefined;
    listener?.(...args);
  }
}
