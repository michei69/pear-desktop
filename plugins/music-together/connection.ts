// The PeerJS connection: the host's id is its raw PeerJS id, and
// events travel as { type, payload, after }.

import {
  type BaseConnectionErrorType,
  type DataConnection,
  type DataConnectionErrorType,
  Peer,
  type PeerError,
  type PeerOptions,
  PeerErrorType,
} from "peerjs";
import type { Logger } from "@pear/sdk";
import { DEFAULT_ICE_ENTRIES, parseIceServers } from "./ice.ts";
import type { ConnectionEventMap, ConnectionEventUnion } from "./types.ts";

export type ConnectionListener = (event: ConnectionEventUnion, conn: DataConnection | null) => void;
export type ConnectionMode = "host" | "guest" | "disconnected";

/** The parts of a connection the session logic uses (a fake one in tests). */
export interface ConnectionLike {
  readonly id: string;
  readonly mode: ConnectionMode;
  waitForReady(): Promise<string>;
  /** Claims the host role: an open socket is not a session (see `markHost`). */
  markHost(): void;
  connect(id: string): Promise<unknown>;
  disconnect(): void;
  broadcast<Event extends keyof ConnectionEventMap>(
    type: Event,
    payload: ConnectionEventMap[Event],
    after?: ConnectionEventUnion[],
  ): Promise<void>;
  on(listener: ConnectionListener): void;
  onConnections(listener: (connection?: DataConnection) => void): void;
}

/** Peer options for a session and for the connection diagnostics. */
export function createPeerOptions(iceServers: RTCIceServer[]): PeerOptions {
  return {
    debug: 0,
    config: {
      iceServers,
      sdpSemantics: "unified-plan",
    },
  };
}

/** The servers a session uses when the page has not passed its config. */
export const DEFAULT_ICE_SERVERS = parseIceServers(DEFAULT_ICE_ENTRIES);

const RECOVERABLE_PEER_ERRORS = new Set<string>([
  PeerErrorType.Network,
  PeerErrorType.ServerError,
  PeerErrorType.SocketError,
  PeerErrorType.SocketClosed,
]);

export class Connection implements ConnectionLike {
  private peer: Peer;
  private _mode: ConnectionMode = "disconnected";
  private connections: Record<string, DataConnection> = {};
  private isDestroyed = false;
  private isReconnecting = false;
  private reconnectAbort: AbortController | undefined;
  private cleanedUp = false;
  private waitOpen: { promise: Promise<string>; resolve(id: string): void; reject(error: unknown): void };
  private listeners: ConnectionListener[] = [];
  private connectionListeners: ((connection?: DataConnection) => void)[] = [];

  constructor(
    private log: Pick<Logger, "warn" | "error">,
    iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS,
  ) {
    this.peer = new Peer(createPeerOptions(iceServers));

    let resolve!: (id: string) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => {});
    this.waitOpen = { promise, resolve, reject };

    this.peer.on("open", (id) => {
      // An open socket is not a session: the mode is claimed by markHost (host) or connect (guest).
      this.waitOpen.resolve(id);
    });
    this.peer.on("connection", async (conn) => {
      // Only a host accepts dial-in peers; a guest's own id must not be relabeled.
      if (this.isDestroyed || this._mode !== "host") {
        try {
          conn.close();
        } catch {
          // Already gone.
        }
        return;
      }
      try {
        await this.registerConnection(conn);
      } catch {
        // The guest went away before the connection opened.
      }
    });
    this.peer.on("disconnected", async () => {
      if (this.isDestroyed) return;
      this.log.warn("lost the signalling server, reconnecting");
      await this.reconnectLoop();
    });
    this.peer.on("close", () => this.cleanup());
    this.peer.on("error", async (err) => {
      if (!this.isDestroyed && RECOVERABLE_PEER_ERRORS.has(err.type)) {
        this.log.warn("recoverable peer error", err.type);
        await this.reconnectLoop();
        return;
      }
      if (err.type === "peer-unavailable") return;
      if (err.type === "unavailable-id") {
        this.log.warn("id no longer available, staying on existing connections");
        this.isReconnecting = false;
        return;
      }
      this.log.error("fatal peer error", err);
      this.waitOpen.reject(err);
      // Fatal error must notify once; disconnect() is already announced and must not re-fire.
      this.notifyClosed();
      this.disconnect();
    });
  }

  waitForReady() {
    return this.waitOpen.promise;
  }

  /** Claims hosting once the session is set up; a guest's peer never becomes a host. */
  markHost() {
    if (!this.isDestroyed && this._mode === "disconnected") this._mode = "host";
  }

  async connect(id: string) {
    this._mode = "guest";
    const conn = this.peer.connect(id, { reliable: true });
    let onError: ((err: PeerError<`${PeerErrorType}`>) => void) | undefined;
    const unavailable = new Promise<never>((_, reject) => {
      onError = (err) => {
        if (err.type === "peer-unavailable") {
          this.peer.off("error", onError!);
          reject(err);
        }
      };
      this.peer.on("error", onError);
      conn.once("open", () => this.peer.off("error", onError!));
      conn.once("close", () => this.peer.off("error", onError!));
    });
    try {
      await Promise.race([this.registerConnection(conn), unavailable]);
    } catch (error) {
      // A failed join that never opens or closes the connection would otherwise
      // leave this peer listener behind for every attempt.
      if (onError) this.peer.off("error", onError);
      throw error;
    }
    return conn;
  }

  disconnect() {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.isReconnecting = false;
    this.reconnectAbort?.abort();
    this._mode = "disconnected";
    for (const conn of this.getConnections()) conn.close({ flush: true });
    if (!this.peer.destroyed) this.peer.destroy();
    else this.cleanup();
  }

  get id() {
    return this.peer.id;
  }

  get mode() {
    return this._mode;
  }

  getConnections() {
    return Object.values(this.connections);
  }

  async broadcast<Event extends keyof ConnectionEventMap>(type: Event, payload: ConnectionEventMap[Event], after?: ConnectionEventUnion[]) {
    await Promise.all(this.getConnections().map((conn) => conn.send({ type, payload, after }) ?? Promise.resolve()));
  }

  on(listener: ConnectionListener) {
    if (!this.listeners.includes(listener)) this.listeners.push(listener);
  }

  onConnections(listener: (connection?: DataConnection) => void) {
    this.connectionListeners.push(listener);
  }

  private async reconnectLoop() {
    if (this.isDestroyed || this.isReconnecting || this.peer.destroyed) return;
    this.isReconnecting = true;
    const abort = new AbortController();
    this.reconnectAbort = abort;
    let attempt = 0;
    while (!this.isDestroyed && this.peer.disconnected && !this.peer.destroyed) {
      attempt += 1;
      const backoff = Math.min(30_000, 1_000 * 2 ** (attempt - 1));
      try {
        this.peer.reconnect();
      } catch (error) {
        this.log.error("reconnect failed", error);
      }
      await new Promise<void>((resolve) => {
        if (abort.signal.aborted) return resolve();
        const timer = setTimeout(resolve, backoff);
        abort.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    if (this.reconnectAbort === abort) this.reconnectAbort = undefined;
    this.isReconnecting = false;
  }

  private notifyClosed() {
    for (const listener of this.listeners) listener({ type: "CONNECTION_CLOSED", payload: null }, null);
    this.listeners = [];
    for (const listener of this.connectionListeners) listener();
    this.connectionListeners = [];
  }

  private cleanup() {
    // Peer emits close more than once: notify only the first, and skip explicit disconnects.
    if (this.cleanedUp) return;
    this.cleanedUp = true;

    this._mode = "disconnected";
    this.connections = {};

    if (this.isDestroyed) {
      this.listeners = [];
      this.connectionListeners = [];
    } else {
      this.notifyClosed();
    }
  }

  private registerConnection(conn: DataConnection) {
    return new Promise<DataConnection>((resolve, reject) => {
      conn.on("open", () => {
        this.connections[conn.connectionId] = conn;
        resolve(conn);
        for (const listener of this.connectionListeners) listener(conn);
        conn.on("data", (data) => {
          if (!isEvent(data)) {
            this.log.warn("invalid data", data);
            return;
          }
          for (const listener of this.listeners) listener(data, conn);
        });
      });
      const onClose = (err?: PeerError<`${DataConnectionErrorType | BaseConnectionErrorType}`>) => {
        if (conn.open) conn.close();
        const wasOpen = Object.hasOwn(this.connections, conn.connectionId);
        delete this.connections[conn.connectionId];
        // One guest going away is not the end of the session: only a peer teardown
        // notifies without a connection (notifyClosed).
        if (wasOpen && !this.isDestroyed) {
          for (const listener of this.connectionListeners) listener(conn);
        }
        if (err) reject(err);
        else if (!wasOpen) reject(new Error("connection closed before opening"));
      };
      conn.on("error", onClose);
      conn.on("close", () => onClose());
    });
  }
}

/** A `{ type, payload }` message; its payload is trusted as sent by a peer. */
function isEvent(data: unknown): data is ConnectionEventUnion {
  return !!data && typeof data === "object" && "type" in data && "payload" in data && !!data.type;
}
