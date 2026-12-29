// A Listen Together room session over the metroserver WebSocket. The server
// mediates host playback, queue updates and guest suggestions.

import {
  MESSAGE,
  MAX_ENVELOPE_BYTES,
  PROTOCOL_FEATURES,
  type MessageType,
  type PayloadMap,
  type PingPayload,
  type PlaybackActionPayload,
  type RoomState,
  type ServerCapabilities,
  type SyncStatePayload,
  type TrackInfo,
  type UserInfo,
  decodeFrame,
  encodeFrame,
  roomStateHash,
} from "./protocol.ts";
import { DEFAULT_SERVER_URL, isAllowedListenTogetherServerUrl } from "./server.ts";

export { DEFAULT_SERVER_URL, isAllowedListenTogetherServerUrl } from "./server.ts";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

/** Advertised to the room server; guests only use it for display. */
export const CLIENT_VERSION = "4.0.0";

const CAPABILITY_TIMEOUT_MS = 10_000;
const RECONNECT_REPLY_TIMEOUT_MS = 20_000;
const INITIAL_PING_INTERVAL_MS = 2_000;
const STEADY_PING_INTERVAL_MS = 15_000;
const INITIAL_CLOCK_SAMPLES = 5;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const MAX_RECONNECT_ATTEMPTS = 15;
const SYNC_RETRY_DELAY_MS = 1_100;
const MAX_TRACKED_REQUESTS = 128;
/** Compressed frames decode asynchronously; cap the backlog so a burst cannot grow memory without bound. */
const MAX_PENDING_FRAMES = 64;
/** Errors for these throwaway messages are logged, not surfaced (queue_too_large excepted). */
const BACKGROUND_REQUEST_TYPES = new Set<string>([MESSAGE.PLAYBACK_ACTION, MESSAGE.BUFFER_READY, MESSAGE.REQUEST_SYNC, MESSAGE.PING]);

function monotonicNow(): number {
  return Math.floor(globalThis.performance?.now() ?? Date.now());
}

/** A guest's local timeline, for the drift report and desync canary pings. */
export interface GuestPlaybackSnapshot {
  trackId: string | undefined;
  /** The upcoming queue, as the server hashes it. */
  queue: TrackInfo[];
  isPlaying: boolean;
  positionMs: number;
  /** The guest has finished loading the room's current track. */
  settled: boolean;
}

/** The parts of the browser WebSocket the session uses (a fake one in tests). */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: never) => void): void;
}

export type SocketFactory = (url: string) => WebSocketLike;

export type SuggestionDecision = "approve" | "reject";
export type SuggestionRequestContext = { action: "suggest"; trackId: string } | { action: SuggestionDecision; suggestionId: string };

export interface RoomEvents {
  state(state: ConnectionState): void;
  /** The server's view of the room, on join/reconnect. */
  room(state: RoomState): void;
  /** A guest is waiting for the host's decision. */
  joinRequest(request: { userId: string; username: string }): void;
  joinRejected(reason: string): void;
  /** A room was created or joined; the host may store this token securely. */
  session(session: { serverUrl: string; roomCode: string; userId: string; sessionToken: string; isHost: boolean }): void;
  /** Authoritative SYNC_PLAYBACK relay. */
  playback(action: PlaybackActionPayload, from: "host"): void;
  /** A full state snapshot, as sent to a joining or reconnecting guest. */
  sync(state: SyncStatePayload): void;
  /** Guests the server is waiting on before it releases a track. */
  bufferWait(payload: PayloadMap["buffer_wait"]): void;
  /** Every guest finished loading the track the server was waiting on. */
  bufferComplete(payload: PayloadMap["buffer_complete"]): void;
  members(users: UserInfo[]): void;
  kicked(reason: string): void;
  hostChanged(newHostId: string, newHostName: string): void;
  /** The server measured this guest's reported position against its own timeline. */
  drift(sample: { positionMs: number; capturedAtServerTime: number; driftMs: number }): void;
  serverRestarting(etaMs: number, reason: string | undefined): void;
  error(error: { code: string; message: string }): void;
  /** The server ended this room (expired session, deleted room, …). */
  closed(reason: string): void;
  /** A guest's suggestion was accepted by the server, with its id. */
  suggestionSubmitted(suggestion: PayloadMap["suggestion_submitted"]): void;
  /** A guest suggested a track to the host. */
  suggestionReceived(suggestion: PayloadMap["suggestion_received"]): void;
  suggestionApproved(suggestion: PayloadMap["suggestion_approved"]): void;
  suggestionRejected(suggestion: PayloadMap["suggestion_rejected"]): void;
  /** The server acknowledged a host's approve/reject suggestion request. */
  suggestionAck(decision: { suggestionId: string; action: SuggestionDecision }): void;
  /** A suggestion request failed; duplicate_suggestion means the track was already pending. */
  suggestionError(failure: SuggestionRequestContext & { code: string; message: string }): void;
}

export interface RoomOptions {
  serverUrl: string;
  clientVersion: string;
  createSocket?: SocketFactory;
  events?: Partial<RoomEvents>;
  /** The guest's local timeline for drift/canary pings. */
  guestPlayback?: () => GuestPlaybackSnapshot | undefined;
  /** 0 disables the keep-alive ping (tests). */
  pingIntervalMs?: number;
  reconnectBaseMs?: number;
}

interface Waiter<T> {
  resolve(value: T): void;
  reject(error: Error): void;
}

type PendingRequest = { kind: "create"; username: string } | { kind: "join"; roomCode: string; username: string };

interface OutstandingPing {
  clientTime: number;
  position?: { positionMs: number; capturedAtServerTime: number };
}

interface IncomingState {
  socket: WebSocketLike;
  pending: number;
  tail: Promise<void> | undefined;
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
  #handshake: { resolve(): void; reject(error: Error): void } | undefined;
  #createWaiter: Waiter<{ roomCode: string; userId: string; sessionToken: string }> | undefined;
  #joinWaiter: Waiter<RoomState> | undefined;
  #resumeWaiter: Waiter<RoomState> | undefined;
  #pendingRequest: PendingRequest | undefined;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempt = 0;
  #reconnectExhausted = false;
  #restoringSession = false;
  #sessionReconnectRejected = false;
  #sessionReconnectError: Error | undefined;
  #restartDelayMs: number | undefined;
  #pingTimer: ReturnType<typeof setTimeout> | undefined;
  #pingSequence = 0;
  #lastPongSequence = 0;
  #outstandingPings = new Map<number, OutstandingPing>();
  #syncRetryTimer: ReturnType<typeof setTimeout> | undefined;
  #nextSyncAt = 0;
  #retriedSync = false;
  #clockOffset: number | undefined;
  #clockSamples = 0;
  #bestRoundTrip = Number.POSITIVE_INFINITY;
  #requestSequence = 0;
  #requestTypes = new Map<number, string>();
  #suggestionRequests = new Map<number, SuggestionRequestContext>();
  #outbound: Promise<void> | undefined;
  #incoming: IncomingState | undefined;

  constructor(options: RoomOptions) {
    const serverUrl = options.serverUrl.trim();
    this.#options = { ...options, serverUrl: isAllowedListenTogetherServerUrl(serverUrl) ? serverUrl : DEFAULT_SERVER_URL };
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

  /** The server's clock, once a pong has been sampled (used for action transit compensation). */
  serverTimeNow(): number | undefined {
    return this.#clockOffset === undefined ? undefined : Math.round(monotonicNow() + this.#clockOffset);
  }

  /** Connects and negotiates the protocol. Reconnecting with a session token restores the room. */
  connect(): Promise<void> {
    if (this.#state === "connected" || this.#state === "connecting") return Promise.resolve();
    this.#closed = false;
    this.#reconnectExhausted = false;
    this.#state = this.#reconnectAttempt > 0 ? "reconnecting" : "connecting";
    this.#emit("state", this.#state);
    // A new transport gets a fresh clock sample and a fresh capability set.
    this.#capabilities = undefined;
    this.#clockOffset = undefined;
    this.#clockSamples = 0;
    this.#nextSyncAt = 0;
    this.#retriedSync = false;
    this.#bestRoundTrip = Number.POSITIVE_INFINITY;
    this.#pingSequence = 0;
    this.#lastPongSequence = 0;
    this.#outstandingPings.clear();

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
      this.#outbound = undefined;
      this.#incoming = { socket, pending: 0, tail: undefined };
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
      };

      socket.addEventListener("open", () => {
        if (this.#socket !== socket) return;
        this.#send(MESSAGE.CLIENT_CAPABILITIES, {
          supportsProtobuf: true,
          supportsCompression: true,
          clientVersion: this.#options.clientVersion,
          features: PROTOCOL_FEATURES,
        });
      });
      socket.addEventListener("message", (event: never) => this.#receive(socket, event));
      socket.addEventListener("close", () => {
        if (this.#socket !== socket) return;
        this.#disconnected(socket);
      });
      socket.addEventListener("error", () => {
        // A close event follows; reconnection is handled there.
      });
    });
  }

  createRoom(username: string): Promise<{ roomCode: string; userId: string; sessionToken: string }> {
    return new Promise((resolve, reject) => {
      this.#createWaiter = { resolve, reject };
      this.#pendingRequest = { kind: "create", username };
      if (this.#state === "connected") {
        this.#sendPendingRequest();
        return;
      }
      this.connect().catch((error: unknown) => {
        if (!this.#closed && this.#state !== "error") return;
        if (!this.#pendingRequest) return;
        this.#pendingRequest = undefined;
        this.#rejectPending(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  joinRoom(roomCode: string, username: string): Promise<RoomState> {
    return new Promise((resolve, reject) => {
      this.#joinWaiter = { resolve, reject };
      this.#pendingRequest = { kind: "join", roomCode, username };
      if (this.#state === "connected") {
        this.#sendPendingRequest();
        return;
      }
      this.connect().catch((error: unknown) => {
        if (!this.#closed && this.#state !== "error") return;
        if (!this.#pendingRequest) return;
        this.#pendingRequest = undefined;
        this.#rejectPending(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Reconnects an existing session with its saved token; resolves once the server restores the room. */
  resume(sessionToken: string, roomCode?: string) {
    if (this.#state === "connected" || this.#state === "connecting") {
      return Promise.reject(new Error("the room is already connected"));
    }
    this.#sessionToken = sessionToken;
    if (roomCode) this.#roomCode = roomCode;
    this.#reconnectAttempt = 0;
    this.#reconnectExhausted = false;
    this.#restoringSession = true;
    this.#sessionReconnectRejected = false;
    this.#sessionReconnectError = undefined;
    return new Promise<RoomState>((resolve, reject) => {
      const waiter = { resolve, reject };
      this.#resumeWaiter = waiter;
      this.connect().catch((error: unknown) => {
        if (this.#resumeWaiter !== waiter) return;
        if (!this.#closed && this.#state !== "error") return;
        this.#resumeWaiter = undefined;
        reject(error instanceof Error ? error : new Error(String(error)));
      });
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
    if (this.#syncRetryTimer !== undefined || monotonicNow() < this.#nextSyncAt) return;
    this.#sendSync(false);
  }

  #sendSync(retry: boolean) {
    this.#nextSyncAt = monotonicNow() + SYNC_RETRY_DELAY_MS;
    this.#retriedSync = retry;
    this.#send(MESSAGE.REQUEST_SYNC, null);
  }

  bufferReady(trackId: string, trackRevision = 0) {
    this.#send(MESSAGE.BUFFER_READY, { trackId, trackRevision });
  }

  /** Host -> everyone: a playback/queue update. The server relays it as SYNC_PLAYBACK. */
  hostPublish(action: PlaybackActionPayload) {
    this.#send(MESSAGE.PLAYBACK_ACTION, action);
  }

  /** Guest -> host: suggest a track for the room's queue. */
  suggestTrack(trackInfo: TrackInfo): boolean {
    return this.#send(MESSAGE.SUGGEST_TRACK, { trackInfo });
  }

  /** Host: approve a waiting suggestion. */
  approveSuggestion(suggestionId: string): boolean {
    return this.#send(MESSAGE.APPROVE_SUGGESTION, { suggestionId });
  }

  /** Host: reject a waiting suggestion. */
  rejectSuggestion(suggestionId: string, reason?: string): boolean {
    return this.#send(MESSAGE.REJECT_SUGGESTION, { suggestionId, reason });
  }

  leaveRoom() {
    if (this.#sessionToken) this.#send(MESSAGE.LEAVE_ROOM, null);
    this.close();
  }

  /** Ends the session locally; no reconnect and no further events. */
  close() {
    this.#closed = true;
    this.#stopTimers();
    this.#sessionToken = undefined;
    this.#pendingRequest = undefined;
    this.#reconnectAttempt = 0;
    this.#reconnectExhausted = false;
    this.#restoringSession = false;
    this.#sessionReconnectRejected = false;
    this.#sessionReconnectError = undefined;
    this.#requestTypes.clear();
    this.#suggestionRequests.clear();
    this.#room = undefined;
    this.#users = [];
    this.#userId = undefined;
    this.#roomCode = undefined;
    this.#host = false;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#incoming = undefined;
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

  #receive(socket: WebSocketLike, event: never) {
    const incoming = this.#incoming;
    if (!incoming || incoming.socket !== socket) return;
    const data = (event as MessageEvent).data;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    if (bytes.length > MAX_ENVELOPE_BYTES) return;
    if (incoming.pending >= MAX_PENDING_FRAMES) {
      // Browser clients may use 1000 or an application-defined close code.
      this.#incoming = undefined;
      socket.close(4008, "too many queued frames");
      return;
    }
    // Queue encoded bytes, so at most one frame expands at a time.
    let decoded: ReturnType<typeof decodeFrame> | undefined;
    if (!incoming.tail) {
      try {
        decoded = decodeFrame(bytes);
      } catch {
        return;
      }
      if (!(decoded instanceof Promise)) {
        this.#handleMessage(socket, decoded);
        return;
      }
    }
    incoming.pending += 1;
    const next = decoded ?? incoming.tail!.then(() => (this.#incoming === incoming ? decodeFrame(bytes) : undefined));
    const tail = Promise.resolve(next)
      .then((message) => {
        if (message && this.#incoming === incoming) this.#handleMessage(socket, message);
      })
      .catch(() => {})
      .finally(() => {
        incoming.pending -= 1;
        if (incoming.tail === tail) incoming.tail = undefined;
      });
    incoming.tail = tail;
  }

  #handleMessage(socket: WebSocketLike, message: { type: MessageType; payload: unknown; requestId: number }) {
    if (this.#socket !== socket) return;
    if (!this.#negotiated) {
      if (message.type !== MESSAGE.SERVER_CAPABILITIES) return;
      const capabilities = message.payload as ServerCapabilities;
      if (!capabilities.supportsProtobuf) {
        this.#protocolIncompatible(socket, new Error("server protocol is incompatible"));
        return;
      }
      this.#capabilities = capabilities;
      this.#negotiated = true;
      this.#state = "connected";
      this.#emit("state", this.#state);
      this.#handshake?.resolve();
      this.#startPing();
      if (this.#pendingRequest) this.#sendPendingRequest();
      else if (this.#sessionToken) {
        // Bound each round trip, so a silent server cannot strand the session
        // and a slow retry schedule can still use its full attempt budget.
        this.#restoringSession = true;
        this.#reconnectTimer = setTimeout(() => {
          if (this.#socket !== socket) return;
          this.#disconnected(socket);
          socket.close();
        }, RECONNECT_REPLY_TIMEOUT_MS);
        this.#send(MESSAGE.RECONNECT, { sessionToken: this.#sessionToken });
      }
      return;
    }
    this.#dispatch(message.type, message.payload, message.requestId);
  }

  #dispatch(type: MessageType, payload: unknown, requestId = 0) {
    const requestType = this.#takeRequestType(requestId);
    switch (type) {
      case MESSAGE.ACK: {
        const suggestion = this.#takeSuggestionRequest(requestId);
        if (suggestion && suggestion.action !== "suggest") {
          this.#emit("suggestionAck", { suggestionId: suggestion.suggestionId, action: suggestion.action });
        }
        return;
      }
      case MESSAGE.ROOM_CREATED: {
        const created = payload as PayloadMap["room_created"];
        this.#userId = created.userId;
        this.#roomCode = created.roomCode;
        this.#sessionToken = created.sessionToken;
        this.#host = true;
        this.#pendingRequest = undefined;
        this.#reconnectAttempt = 0;
        this.#restoringSession = false;
        this.#sessionReconnectRejected = false;
        this.#sessionReconnectError = undefined;
        this.#emit("session", {
          serverUrl: this.#options.serverUrl,
          roomCode: created.roomCode,
          userId: created.userId,
          sessionToken: created.sessionToken,
          isHost: true,
        });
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
        this.#pendingRequest = undefined;
        this.#reconnectAttempt = 0;
        this.#restoringSession = false;
        this.#sessionReconnectRejected = false;
        this.#sessionReconnectError = undefined;
        this.#emit("session", {
          serverUrl: this.#options.serverUrl,
          roomCode: approved.roomCode,
          userId: approved.userId,
          sessionToken: approved.sessionToken,
          isHost: false,
        });
        this.#applyRoom(approved.state);
        this.#joinWaiter?.resolve(approved.state);
        this.#joinWaiter = undefined;
        return;
      }
      case MESSAGE.JOIN_REJECTED: {
        const rejected = payload as PayloadMap["join_rejected"];
        this.#pendingRequest = undefined;
        this.#reconnectAttempt = 0;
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
        const existing = this.#users.find((user) => user.userId === reconnected.userId);
        this.#upsertUser({
          userId: reconnected.userId,
          username: reconnected.username,
          isHost: existing?.isHost ?? this.#room?.hostId === reconnected.userId,
          isConnected: true,
        });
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
      case MESSAGE.SYNC_STATE: {
        clearTimeout(this.#syncRetryTimer);
        this.#syncRetryTimer = undefined;
        this.#emit("sync", payload as SyncStatePayload);
        return;
      }
      case MESSAGE.BUFFER_WAIT: {
        this.#emit("bufferWait", payload as PayloadMap["buffer_wait"]);
        return;
      }
      case MESSAGE.BUFFER_COMPLETE: {
        this.#emit("bufferComplete", payload as PayloadMap["buffer_complete"]);
        return;
      }
      case MESSAGE.PONG: {
        const pong = payload as PayloadMap["pong"];
        if (pong.sequence <= this.#lastPongSequence) return;
        const ping = this.#outstandingPings.get(pong.sequence);
        if (!ping || ping.clientTime !== pong.clientTime) return;
        const firstSample = this.#clockSamples === 0;
        if (!this.#recordClockSample(pong)) return;
        this.#lastPongSequence = pong.sequence;
        for (const sequence of this.#outstandingPings.keys()) {
          if (sequence <= pong.sequence) this.#outstandingPings.delete(sequence);
        }
        // Metroserver pushes SYNC_STATE alongside a mismatch. A second
        // request here consumes the same rate limit as that correction.
        if (pong.stateMismatch) return;
        if (firstSample && !this.#host && this.#room) this.requestSync();
        if (pong.driftValid && ping.position) {
          this.#emit("drift", {
            positionMs: ping.position.positionMs,
            capturedAtServerTime: ping.position.capturedAtServerTime,
            driftMs: pong.driftMs,
          });
        }
        return;
      }
      case MESSAGE.KICKED: {
        const kicked = payload as PayloadMap["kicked"];
        this.#emit("kicked", kicked.reason);
        this.#resumeWaiter?.reject(new Error(kicked.reason || "kicked from the room"));
        this.#resumeWaiter = undefined;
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
      case MESSAGE.SERVER_CAPABILITIES: {
        const capabilities = payload as ServerCapabilities;
        if (!capabilities.supportsProtobuf) {
          this.#protocolIncompatible(this.#socket, new Error("server protocol is incompatible"));
          return;
        }
        this.#capabilities = capabilities;
        return;
      }
      case MESSAGE.SERVER_RESTARTING: {
        const restarting = payload as PayloadMap["server_restarting"];
        const eta = Math.min(60_000, Math.max(0, restarting.etaMs));
        this.#restartDelayMs = eta + Math.floor(Math.random() * (eta / 2 + 1));
        this.#emit("serverRestarting", restarting.etaMs, restarting.reason);
        return;
      }
      case MESSAGE.ERROR: {
        const error = payload as PayloadMap["error"];
        const suggestion = this.#takeSuggestionRequest(requestId);
        if (suggestion) this.#emit("suggestionError", { ...suggestion, code: error.code, message: error.message });
        // Coalesce rate-limit replies and retry once. A second refusal waits
        // for the next independent sync trigger instead of polling forever.
        if (error.code === "sync_rate_limited") {
          if (!this.#retriedSync && this.#syncRetryTimer === undefined) {
            this.#syncRetryTimer = setTimeout(() => {
              this.#syncRetryTimer = undefined;
              this.#sendSync(true);
            }, SYNC_RETRY_DELAY_MS);
          }
          return;
        }
        this.#emit("error", error);
        // A rejected ping/playback/buffer_ready is a stale or throttled observation.
        if (requestType && BACKGROUND_REQUEST_TYPES.has(requestType) && error.code !== "queue_too_large") return;
        // A restored/reconnecting session may race the old socket for a moment; retry
        // it like Metrolist does instead of discarding the saved token immediately.
        const failure = new Error(error.message || error.code);
        const retryingSession =
          error.code === "session_not_found" &&
          this.#sessionToken !== undefined &&
          (this.#restoringSession || this.#resumeWaiter !== undefined);
        if (retryingSession) {
          this.#sessionReconnectRejected = true;
          this.#sessionReconnectError = failure;
          const socket = this.#socket;
          this.#disconnected(socket);
          try {
            socket?.close();
          } catch {
            // Already gone.
          }
          return;
        }
        // A room that does not exist (or a refused round trip) must fail the
        // pending create/join now, not after the caller's timeout.
        this.#pendingRequest = undefined;
        this.#rejectPending(failure);
        const terminal =
          this.#sessionToken !== undefined &&
          (error.code === "session_not_found" ||
            error.code === "session_expired" ||
            error.code === "room_not_found" ||
            error.code === "not_in_room" ||
            (!this.#host && error.code === "user_not_found") ||
            error.message === "User not found in room" ||
            error.message === "You are not in a room");
        if (terminal) {
          const reason = error.message || error.code;
          this.close();
          this.#emit("closed", reason);
        }
        return;
      }
      case MESSAGE.SUGGESTION_SUBMITTED: {
        this.#suggestionRequests.delete(requestId);
        this.#emit("suggestionSubmitted", payload as PayloadMap["suggestion_submitted"]);
        return;
      }
      case MESSAGE.SUGGESTION_RECEIVED: {
        this.#emit("suggestionReceived", payload as PayloadMap["suggestion_received"]);
        return;
      }
      case MESSAGE.SUGGESTION_APPROVED: {
        this.#emit("suggestionApproved", payload as PayloadMap["suggestion_approved"]);
        return;
      }
      case MESSAGE.SUGGESTION_REJECTED: {
        this.#emit("suggestionRejected", payload as PayloadMap["suggestion_rejected"]);
        return;
      }
      case MESSAGE.RECONNECTED: {
        clearTimeout(this.#reconnectTimer);
        this.#reconnectTimer = undefined;
        const reconnected = payload as PayloadMap["reconnected"];
        this.#userId = reconnected.userId;
        this.#roomCode = reconnected.roomCode;
        this.#host = reconnected.isHost;
        this.#pendingRequest = undefined;
        this.#reconnectAttempt = 0;
        this.#restoringSession = false;
        this.#sessionReconnectRejected = false;
        this.#sessionReconnectError = undefined;
        this.#applyRoom(reconnected.state);
        this.#resumeWaiter?.resolve(reconnected.state);
        this.#resumeWaiter = undefined;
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

  #sendPendingRequest(): boolean {
    const pending = this.#pendingRequest;
    if (!pending) return false;
    return pending.kind === "create"
      ? this.#send(MESSAGE.CREATE_ROOM, { username: pending.username })
      : this.#send(MESSAGE.JOIN_ROOM, { roomCode: pending.roomCode, username: pending.username });
  }

  #send(type: MessageType, payload: unknown) {
    const socket = this.#socket;
    if (!socket || socket.readyState !== 1) return false;
    const requestId = this.serverFeatures.includes("request_id") ? this.#trackRequest(type) : 0;
    if (requestId) {
      if (type === MESSAGE.SUGGEST_TRACK) {
        this.#suggestionRequests.set(requestId, {
          action: "suggest",
          trackId: (payload as PayloadMap["suggest_track"]).trackInfo.id,
        });
      } else if (type === MESSAGE.APPROVE_SUGGESTION || type === MESSAGE.REJECT_SUGGESTION) {
        this.#suggestionRequests.set(requestId, {
          action: type === MESSAGE.APPROVE_SUGGESTION ? "approve" : "reject",
          suggestionId: (payload as PayloadMap["approve_suggestion"]).suggestionId,
        });
      }
    }
    try {
      const frame = encodeFrame(type, payload as PayloadMap[MessageType], requestId, !!this.#capabilities?.supportsCompression);
      // A seek must never overtake a change_track awaiting compression. Leave
      // closes the transport immediately and supersedes any queued updates.
      if (frame instanceof Uint8Array && (!this.#outbound || type === MESSAGE.LEAVE_ROOM)) {
        socket.send(frame);
      } else {
        const sent = Promise.allSettled([this.#outbound, frame])
          .then(([, result]) => {
            if (result.status === "rejected") throw result.reason;
            const bytes = result.value;
            if (this.#socket === socket && socket.readyState === 1) socket.send(bytes);
          })
          .catch((error: unknown) => {
            if (this.#socket === socket) this.#dispatch(MESSAGE.ERROR, { code: "send_failed", message: String(error) }, requestId);
          })
          .finally(() => {
            if (this.#outbound === sent) this.#outbound = undefined;
          });
        this.#outbound = sent;
      }
      return true;
    } catch {
      return false;
    }
  }

  #trackRequest(type: string) {
    const id = ++this.#requestSequence;
    this.#requestTypes.set(id, type);
    if (this.#requestTypes.size > MAX_TRACKED_REQUESTS) {
      const oldest = this.#requestTypes.keys().next().value;
      if (oldest !== undefined) {
        this.#requestTypes.delete(oldest);
        this.#suggestionRequests.delete(oldest);
      }
    }
    return id;
  }

  #takeRequestType(requestId: number) {
    if (!requestId) return undefined;
    const type = this.#requestTypes.get(requestId);
    this.#requestTypes.delete(requestId);
    return type;
  }

  #takeSuggestionRequest(requestId: number): SuggestionRequestContext | undefined {
    if (!requestId) return undefined;
    const context = this.#suggestionRequests.get(requestId);
    this.#suggestionRequests.delete(requestId);
    return context;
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

  #protocolIncompatible(socket: WebSocketLike | undefined, error: Error) {
    // A protocol failure is not retryable; stop reconnecting and surface the error.
    this.#closed = true;
    const handshake = this.#handshake;
    this.#handshake = undefined;
    this.#stopTimers();
    this.#state = "error";
    this.#emit("state", this.#state);
    handshake?.reject(error);
    this.#rejectPending(error);
    this.#reconnectAttempt = 0;
    this.#reconnectExhausted = false;
    this.#restoringSession = false;
    this.#sessionReconnectRejected = false;
    this.#sessionReconnectError = undefined;
    this.#socket = undefined;
    this.#incoming = undefined;
    this.#negotiated = false;
    this.#requestTypes.clear();
    this.#suggestionRequests.clear();
    try {
      socket?.close();
    } catch {
      // Already gone.
    }
  }

  #disconnected(socket: WebSocketLike | undefined = this.#socket) {
    if (socket !== this.#socket) return;
    this.#stopPing();
    clearTimeout(this.#syncRetryTimer);
    this.#syncRetryTimer = undefined;
    this.#socket = undefined;
    this.#incoming = undefined;
    this.#negotiated = false;
    this.#requestTypes.clear();
    this.#suggestionRequests.clear();
    this.#handshake?.reject(new Error("the connection closed during negotiation"));
    this.#handshake = undefined;
    if (this.#closed) return;
    const shouldReconnect = this.#sessionToken !== undefined || this.#pendingRequest !== undefined || this.#resumeWaiter !== undefined;
    if (!shouldReconnect) {
      this.#rejectPending(new Error("the connection closed"));
      this.#state = "disconnected";
      this.#emit("state", this.#state);
      return;
    }
    if (this.#reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.#exhaustReconnect();
      return;
    }
    this.#restoringSession = true;
    this.#state = "reconnecting";
    this.#emit("state", this.#state);
    this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.#closed) return;
    clearTimeout(this.#reconnectTimer);
    const base = this.#options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    const announced = this.#restartDelayMs;
    this.#restartDelayMs = undefined;
    if (announced === undefined && this.#reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      this.#exhaustReconnect();
      return;
    }
    const backoff = Math.min(base * 2 ** this.#reconnectAttempt, RECONNECT_MAX_MS);
    const delay = announced ?? backoff + Math.floor(Math.random() * Math.max(backoff / 5, 1));
    if (announced === undefined) this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closed) return;
      this.connect().catch(() => {
        if (this.#closed || this.#reconnectTimer !== undefined || this.#socket || this.#reconnectExhausted) return;
        if (this.#reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
          this.#exhaustReconnect();
          return;
        }
        this.#state = "reconnecting";
        this.#emit("state", this.#state);
        this.#scheduleReconnect();
      });
    }, delay);
  }

  #exhaustReconnect() {
    if (this.#reconnectExhausted) return;
    this.#reconnectExhausted = true;
    const failure = this.#sessionReconnectError ?? new Error("the connection could not be restored");
    const rejectedSession = this.#sessionReconnectRejected;
    this.#stopTimers();
    this.#socket = undefined;
    this.#incoming = undefined;
    this.#negotiated = false;
    this.#requestTypes.clear();
    this.#suggestionRequests.clear();
    this.#rejectPending(failure);
    this.#restoringSession = false;
    if (rejectedSession) {
      this.#sessionToken = undefined;
      this.#room = undefined;
      this.#users = [];
      this.#userId = undefined;
      this.#roomCode = undefined;
      this.#host = false;
      this.#reconnectAttempt = 0;
      this.#sessionReconnectRejected = false;
      this.#sessionReconnectError = undefined;
      this.#state = "error";
      this.#emit("state", this.#state);
      this.#emit("closed", failure.message || "session_not_found");
      return;
    }
    this.#state = "error";
    this.#emit("state", this.#state);
  }

  #rejectPending(error: Error) {
    this.#pendingRequest = undefined;
    this.#createWaiter?.reject(error);
    this.#createWaiter = undefined;
    this.#joinWaiter?.reject(error);
    this.#joinWaiter = undefined;
    this.#resumeWaiter?.reject(error);
    this.#resumeWaiter = undefined;
  }

  #startPing() {
    this.#stopPing();
    const fixed = this.#options.pingIntervalMs;
    if (fixed === 0) return;
    const tick = () => {
      if (!this.#socket || this.#closed) return;
      this.#send(MESSAGE.PING, this.#pingPayload());
      const delay = fixed ?? (this.#clockSamples < INITIAL_CLOCK_SAMPLES ? INITIAL_PING_INTERVAL_MS : STEADY_PING_INTERVAL_MS);
      this.#pingTimer = setTimeout(tick, delay);
    };
    tick();
  }

  #pingPayload(): PingPayload {
    const ping: PingPayload = { clientTime: monotonicNow(), sequence: ++this.#pingSequence };
    if (!this.#host && this.#room) {
      const features = this.serverFeatures;
      const snapshot = this.#options.guestPlayback?.();
      if (snapshot) {
        if (features.includes("desync_canary")) {
          ping.hasStateHash = true;
          ping.stateHash = roomStateHash(snapshot.trackId, snapshot.queue);
        }
        const serverNow = this.serverTimeNow();
        if (
          features.includes("drift_report") &&
          serverNow !== undefined &&
          snapshot.trackId !== undefined &&
          snapshot.settled &&
          snapshot.isPlaying
        ) {
          const position = Math.max(0, Math.round(snapshot.positionMs));
          ping.hasPosition = true;
          ping.trackId = snapshot.trackId;
          ping.position = position;
          ping.positionCapturedAtServerTime = serverNow;
        }
      }
    }
    const outstanding: OutstandingPing = { clientTime: ping.clientTime };
    if (ping.hasPosition && ping.position !== undefined && ping.positionCapturedAtServerTime !== undefined) {
      outstanding.position = {
        positionMs: ping.position,
        capturedAtServerTime: ping.positionCapturedAtServerTime,
      };
    }
    this.#outstandingPings.set(ping.sequence, outstanding);
    if (this.#outstandingPings.size > MAX_TRACKED_REQUESTS) {
      const oldest = this.#outstandingPings.keys().next().value;
      if (oldest !== undefined) this.#outstandingPings.delete(oldest);
    }
    return ping;
  }

  #recordClockSample(pong: PayloadMap["pong"]) {
    const receivedAt = monotonicNow();
    if (pong.clientTime < 0 || pong.clientTime > receivedAt || receivedAt - pong.clientTime > 5_000) return false;
    if (pong.serverReceiveTime <= 0 || pong.serverReceiveTime > pong.serverSendTime) return false;
    const roundTrip = Math.max(0, receivedAt - pong.clientTime - (pong.serverSendTime - pong.serverReceiveTime));
    if (roundTrip > 2_000) return false;
    if (this.#bestRoundTrip !== Number.POSITIVE_INFINITY && roundTrip > this.#bestRoundTrip + 500) return false;
    const sample = pong.serverSendTime + roundTrip / 2 - receivedAt;
    const weight = roundTrip <= this.#bestRoundTrip + 50 ? 0.25 : 0.05;
    this.#clockOffset = this.#clockOffset === undefined ? sample : this.#clockOffset + (sample - this.#clockOffset) * weight;
    this.#bestRoundTrip = Math.min(this.#bestRoundTrip, roundTrip);
    this.#clockSamples += 1;
    return true;
  }

  #stopPing() {
    if (this.#pingTimer !== undefined) clearTimeout(this.#pingTimer);
    this.#pingTimer = undefined;
    this.#outstandingPings.clear();
  }

  #stopTimers() {
    this.#stopPing();
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    clearTimeout(this.#syncRetryTimer);
    this.#syncRetryTimer = undefined;
    this.#restartDelayMs = undefined;
    this.#handshake?.reject(new Error("the room was closed"));
    this.#handshake = undefined;
  }

  #emit<K extends keyof RoomEvents>(event: K, ...args: Parameters<RoomEvents[K]>) {
    const listener = this.#events[event] as ((...values: Parameters<RoomEvents[K]>) => void) | undefined;
    listener?.(...args);
  }
}
