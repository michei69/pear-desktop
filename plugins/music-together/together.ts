// Music Together session logic: hosting and joining over PeerJS, with YTM's own
// queue shared (queue.ts). The wire format stays compatible with other clients.

import type { DataConnection } from "peerjs";
import type { Logger, YTPlayerApi } from "@pear/sdk";
import { patchMethod } from "@pear/sdk/util";
import type { Translate } from "@pear/sdk/i18n";
import type { ConnectionLike } from "./connection.ts";
import { createIgnoreGate } from "./ignore-gate.ts";
import { roomCodeFromInput, roomInviteLink } from "./listen-together/invitation.ts";
import {
  guestEvent,
  playbackAction,
  publishableQueue,
  queueAction,
  roomQueue,
  trackInfo,
  upcomingTracks,
} from "./listen-together/mapping.ts";
import type { PlaybackActionPayload, RoomState, SyncStatePayload, TrackInfo, UserInfo } from "./listen-together/protocol.ts";
import type { ConnectionState, GuestPlaybackSnapshot, RoomEvents } from "./listen-together/room.ts";
import { Queue, type QueueElement } from "./queue.ts";
import {
  type ConnectionEventMap,
  type ConnectionEventUnion,
  getDefaultProfile,
  type Permission,
  PERMISSIONS,
  type Account,
  type Profile,
  type VideoData,
  avatarUrl,
} from "./types.ts";

/** What the session needs from the page, so tests can fake it. */
/** The parts of a metroserver room the session drives (a fake one in tests). */
export interface RoomLike {
  readonly state: ConnectionState;
  readonly roomCode: string | undefined;
  readonly userId: string | undefined;
  readonly isHost: boolean;
  readonly users: UserInfo[];
  connect(): Promise<void>;
  createRoom(username: string): Promise<{ roomCode: string; userId: string; sessionToken: string }>;
  joinRoom(roomCode: string, username: string): Promise<RoomState>;
  approveJoin(userId: string): void;
  rejectJoin(userId: string, reason?: string): void;
  kickUser(userId: string, reason?: string): void;
  hostPublish(action: PlaybackActionPayload): void;
  guestAction(action: PlaybackActionPayload): void;
  requestSync(): void;
  /** A guest tells the server it loaded the room's track (it then gets a seek/play resync). */
  bufferReady(trackId: string, trackRevision?: number): void;
  /** The server's clock, once a pong has calibrated it. */
  serverTimeNow(): number | undefined;
  leaveRoom(): void;
  close(): void;
}

/** A peer on either transport: only its id is used, for queue ownership. */
type RemotePeer = { peer: string };

type Dispatch = (action: { type?: string }) => unknown;
type DispatchHost = { dispatch?: Dispatch };
type StoreApp = HTMLElement & DispatchHost & { ytmusicReduxBehavior?: { store?: { store?: DispatchHost } } };

/** One person in the session, whichever transport they came in on. */
export interface Participant {
  id: string;
  name: string;
  thumbnail: string;
  host: boolean;
  connected: boolean;
  /** Set for metroserver members, so the host can remove them; absent for PeerJS peers. */
  roomUserId?: string;
}

export interface TogetherEnvironment {
  createConnection(): ConnectionLike;
  /** Creates a Listen Together room; omit for PeerJS only (tests, older builds). */
  createRoom?(events: Partial<RoomEvents>, guestPlayback?: () => GuestPlaybackSnapshot | undefined): RoomLike;
  queueElement(): QueueElement | null;
  player(): YTPlayerApi | null;
  /** YTM's toast. */
  toast(message: string): void;
  t: Translate;
  /** The signed-in account, used for the user's profile; `null` when signed out. */
  account(): Account | null;
  /** The user's name for others (empty: "Guest 1234"). */
  name(): string;
  defaultPermission(): Permission;
  /** Whether a room guest follows the host's volume level. */
  syncHostVolume(): boolean;
  /** Sets the volume through YTM's UI path, so the slider follows. */
  setVolume(volume: number): void;
  log: Pick<Logger, "warn" | "error">;
}

export type Mode = "disconnected" | "host" | "guest";

/** Seeks closer than this are left alone. */
const SEEK_TOLERANCE_S = 3;
/** The player reports progress several times a second; a 1 s cadence is plenty to notice drift. */
const PROGRESS_INTERVAL_MS = 1000;
const PLAYING = 1;
const PAUSED = 2;
/** How long hosting or joining waits for PeerJS (signalling server, then the host) before failing. */
const CONNECT_TIMEOUT_MS = 20_000;

/** What a guest's SYNC_PROGRESS may change on the host; the host's own changes rank above all. */
const PERMISSION_LEVEL: Record<Permission, number> = { "host-only": 0, playlist: 1, all: 2 };
const HOST_LEVEL = 3;
const CONTROLS_QUEUE = 1;
const CONTROLS_PLAYER = 2;
/** Metrolist publishes the playing position on a 3 s bucket, not every second. */
const ROOM_POSITION_BUCKET_MS = 3_000;

/** Player methods a room guest may not use: the host owns playback. */
const LOCKED_PLAYER_METHODS = [
  "playVideo",
  "pauseVideo",
  "seekTo",
  "seekBy",
  "seekToLiveHead",
  "seekToStreamTime",
  "requestSeekToWallTimeSeconds",
  "nextVideo",
  "previousVideo",
  "playVideoAt",
  "setPlaybackRate",
  "setShuffle",
  "setLoop",
  "setLoopVideo",
  "setLoopRange",
  "setAutonav",
  "setAutonavState",
  "cuePlaylist",
  "loadPlaylist",
] as const;

/** Loads a room guest may only use for the track the host says is current. */
const LOCKED_LOAD_METHODS = [
  "loadVideoById",
  "cueVideoById",
  "loadVideoByUrl",
  "cueVideoByUrl",
  "loadVideoByPlayerVars",
  "cueVideoByPlayerVars",
  "preloadVideoById",
  "preloadVideoByPlayerVars",
  "enqueueVideoByPlayerVars",
  "queueNextVideo",
] as const;

export class Together {
  connection: ConnectionLike | undefined;
  /** The Listen Together (metroserver) room running beside the PeerJS session. */
  room: RoomLike | undefined;
  /** Guests waiting for the host's decision in the room. */
  joinRequests: { userId: string; username: string }[] = [];
  /** The room code a join is waiting on for the host's approval, empty otherwise. */
  pendingCode = "";
  queue: Queue | undefined;
  permission: Permission;
  profiles: Record<string, Profile> = {};
  /** Hosting or joining is under way. */
  connecting = false;
  /** The room's displayed tracks (current first), for guest actions and rebasing queue updates. */
  #roomTracks: TrackInfo[] = [];
  /** The room's current track and timeline, applied once that track has loaded. */
  #roomWanted: { trackId: string; position: number; playing: boolean; effectiveAt: number | undefined } | undefined;
  /** Patches installed while this window is a room guest. */
  #controlLock: (() => void)[] = [];
  /** The host's queue listener, kept so a promotion/demotion can detach it. */
  #hostListener: ((event: ConnectionEventUnion, conn?: DataConnection | null) => Promise<void>) | undefined;
  #hostAttached: ConnectionLike | undefined;
  /** A promotion's PeerJS start, cancellable by stop() or a newer promotion. */
  #promotionToken = 0;
  #promotionRunning = false;
  /** Bumped by unlock, so a late resolvePlayerApi() cannot re-lock an ended session. */
  #lockGeneration = 0;
  #roomWatch: (() => void) | undefined;
  /** Set around the plugin's own player calls, which must pass the lock. */
  #allowPlayer = 0;
  #lastRoomTrackId: string | undefined;
  #lastRoomQueueKey = "";
  #lastRoomPositionBucket = -1;
  #lastRoomVolume: number | undefined;
  /** Monotonic host observation counter; the server drops older play/pause/seek actions. */
  #hostSequence = 0;
  /** The revision of the last room change_track, acknowledged with buffer_ready. */
  #latestRoomRevision = 0;
  #bufferReadyKey = "";
  /** The server time of the last host action applied here, for drift correction. */
  #roomLastUpdate = 0;
  /** The newest room revision applied; older relayed actions are stale. */
  #roomPlaybackRevision = 0;
  #env: TogetherEnvironment;
  #me: Omit<Profile, "id"> | undefined;
  /** Held while a remote edit is applied, so the player's echo is not sent back. */
  #gate = createIgnoreGate();
  /** The host's last progress broadcast, to hold its 1 s cadence. */
  #lastProgressAt = 0;
  /** The queue changed after a track loaded: share the follow-up change too. */
  #shareFollowUp = false;
  #rollback: (() => void)[] = [];
  #listeners = new Set<() => void>();
  /** Bumped by every host, join and stop: an attempt that sees another number was stopped or superseded. */
  #attempt = 0;

  constructor(env: TogetherEnvironment) {
    this.#env = env;
    this.permission = env.defaultPermission();
  }

  get mode(): Mode {
    // A room session outlives the PeerJS transport it was created beside.
    if (this.room?.roomCode) return this.room.isHost ? "host" : "guest";
    return this.connection?.mode ?? "disconnected";
  }

  get id() {
    return this.connection?.id ?? "";
  }

  /** The code Metrolist guests enter, empty until the room is created. */
  get roomCode() {
    return this.room?.roomCode ?? "";
  }

  get roomInviteLink() {
    return this.roomCode ? roomInviteLink(this.roomCode) : null;
  }

  get roomMembers() {
    return this.room?.users ?? [];
  }

  get isRoomHost() {
    return this.room?.isHost ?? false;
  }

  /** A room join is waiting for the host's decision (no timeout). */
  get pendingApproval() {
    return this.pendingCode !== "";
  }

  /**
   * Everyone in the session: PeerJS peers first, then room members the Peers
   * list does not already name (the same person hosts both transports).
   */
  get participants(): Participant[] {
    const people: Participant[] = [];
    // When this window hosts, the PeerJS profile below already is the room host.
    const localHostId = this.connection?.mode === "host" ? this.connection.id : undefined;
    // A pear guest sees the host as both a PeerJS profile and a room member.
    const peerNames = new Set(Object.values(this.profiles).map((profile) => profile.name.trim().toLowerCase()));
    for (const profile of Object.values(this.profiles)) {
      people.push({
        id: profile.id,
        name: profile.name,
        thumbnail: profile.thumbnail,
        host: profile.id === localHostId,
        connected: true,
      });
    }
    for (const member of this.roomMembers) {
      // Only the host can be the same person on both transports. Guests with the
      // same display name (the same account on two devices) are separate people.
      if (member.isHost && (localHostId || peerNames.has(member.username.trim().toLowerCase()))) continue;
      people.push({
        id: member.userId,
        name: member.username,
        thumbnail: avatarUrl(member.username),
        host: member.isHost,
        connected: member.isConnected,
        roomUserId: member.userId,
      });
    }
    return people;
  }

  subscribe(listener: () => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #emit() {
    for (const listener of this.#listeners) listener();
  }

  #profile(id: string): Profile {
    // A signed-in user shows their account profile; guests get a generated one.
    const account = this.#env.account();
    if (account) return { id, ...account };
    if (!this.#me) {
      const name = this.#env.name().trim();
      const { id: _, ...me } = getDefaultProfile(id, Date.now().toString(), name || undefined);
      this.#me = me;
    }
    return { id, ...this.#me };
  }

  #putProfile(id: string, profile?: Profile) {
    const existing = this.profiles[id];
    if (profile === undefined) {
      if (!existing) return;
      delete this.profiles[id];
    } else {
      // Profiles are re-sent wholesale on every sync; rebuilding the queue and the
      // panel for an unchanged entry would re-decode every avatar image.
      if (existing?.name === profile.name && existing.handleId === profile.handleId && existing.thumbnail === profile.thumbnail) return;
      this.profiles[id] = profile;
    }
    this.queue?.syncQueueOwner();
    this.#emit();
  }

  #makeQueue() {
    const element = this.#env.queueElement();
    if (!element) return undefined;
    return new Queue({ queue: element, getProfile: (id) => this.profileFor(id), t: this.#env.t });
  }

  /** The profile the queue shows for an owner: a PeerJS id, a room user id, or "host". */
  profileFor(id: string): Profile | undefined {
    const known = this.profiles[id];
    if (known) return known;
    if (id === "host" && this.room?.isHost) {
      const me = this.connection?.id ? this.profiles[this.connection.id] : undefined;
      if (me) return { ...me, id };
    }
    const member = id === "host" ? this.roomMembers.find((entry) => entry.isHost) : this.roomMembers.find((entry) => entry.userId === id);
    if (!member) return undefined;
    return {
      id,
      handleId: `#listen-together:${member.userId}`,
      name: member.username,
      thumbnail: avatarUrl(member.username),
    };
  }

  /** Hosts a session; the id to share is `id`. */
  async host() {
    const attempt = this.#begin();
    try {
      const connection = this.#env.createConnection();
      this.connection = connection;
      const ready = await withTimeout(connection.waitForReady(), CONNECT_TIMEOUT_MS).catch(() => null);
      if (attempt !== this.#attempt) return this.#abandon(connection);
      if (!ready) return this.#fail(this.#env.t("plugins.music-together.toast.host-failed", "Failed to host Music Together"));
      const queue = this.#makeQueue();
      if (!queue) return this.#fail(this.#env.t("plugins.music-together.toast.host-failed", "Failed to host Music Together"));
      this.queue = queue;
      // An open signalling socket is not a session: hosting is claimed once the
      // queue is ours, so a join still waiting for the host cannot look like one.
      connection.markHost();
      this.profiles = {};
      const me = this.#profile(connection.id);
      this.#putProfile(connection.id, me);
      queue.setOwner(me);
      queue.setVideoList(queue.videoDataFromQueue(), false);
      queue.syncQueueOwner();
      queue.initQueue();
      queue.injection();

      this.#attachHost(connection, queue);
      // Best effort: the PeerJS session must not wait for (or fail with) metroserver.
      void this.#hostRoom();
      return true;
    } finally {
      this.#end(attempt);
    }
  }

  /** Wires a claimed host connection to the queue, player and peers. */
  #attachHost(connection: ConnectionLike, queue: Queue) {
    if (this.#hostAttached === connection) return;
    this.#hostAttached = connection;
    connection.onConnections((conn) => this.#watchPeer(connection, conn));
    const listener = this.#makeHostListener();
    this.#hostListener = listener;
    connection.on(listener);
    queue.on(listener);
    this.#startSync();
  }

  /** The host's event loop: queue edits and peer events, serialized through the gate. */
  #makeHostListener() {
    const listener = async (event: ConnectionEventUnion, conn?: DataConnection | null) => {
      this.#gate.hold();
      try {
        await this.#onHostEvent(event, conn ?? null, listener);
        if (event.after) {
          const now = event.after.shift();
          if (now) {
            now.after = event.after;
            await listener(now, conn);
          }
        }
      } finally {
        this.#gate.release();
      }
    };
    return listener;
  }

  /** Drops the PeerJS host when the room promotes someone else. The room stays. */
  #stopPeerHost() {
    this.#promotionToken += 1;
    this.#promotionRunning = false;
    const connection = this.connection;
    this.connection = undefined;
    this.#hostAttached = undefined;
    if (this.#hostListener) this.queue?.off(this.#hostListener);
    this.#hostListener = undefined;
    connection?.disconnect();
    for (const rollback of this.#rollback.splice(0)) rollback();
    if (this.queue) {
      const me = this.profileFor(this.room?.userId ?? "guest") ?? this.#profile(this.room?.userId ?? "guest");
      this.queue.setOwner(me);
      this.queue.syncQueueOwner();
    }
    this.profiles = {};
    this.#emit();
  }

  #watchPeer(connection: ConnectionLike, conn?: DataConnection | null) {
    // Closing it ourselves (stop) reports once more; that's not news.
    if (this.connection !== connection) return;
    // No connection: PeerJS itself went away, so the session is over.
    if (!conn) {
      this.#env.toast(this.#env.t("plugins.music-together.toast.disconnected", "Music Together disconnected"));
      return this.stop();
    }
    // One guest going away: the session stays, only that peer leaves.
    if (!conn.open) {
      this.#env.toast(
        this.#env.t("plugins.music-together.toast.user-disconnected", "{{name}} left Music Together", {
          name: this.profiles[conn.peer]?.name,
        }),
      );
      this.#putProfile(conn.peer, undefined);
    }
  }

  /**
   * Starts a PeerJS host beside the room when the metroserver promotes this
   * window. A room-only guest has no PeerJS id, so become a real host too.
   */
  async #hostPeerAfterPromotion(room: RoomLike) {
    if (this.#promotionRunning || this.connection?.mode === "host") return;
    this.#promotionRunning = true;
    const token = ++this.#promotionToken;
    try {
      // A stale guest connection (if any) must not coexist with hosting.
      this.connection?.disconnect();
      this.connection = undefined;
      const connection = this.#env.createConnection();
      this.connection = connection;
      const ready = await withTimeout(connection.waitForReady(), CONNECT_TIMEOUT_MS).catch(() => null);
      if (token !== this.#promotionToken || this.room !== room || !room.isHost) {
        this.#abandon(connection);
        return;
      }
      if (!ready) {
        connection.disconnect();
        if (this.connection === connection) this.connection = undefined;
        this.#env.toast(
          this.#env.t(
            "plugins.music-together.toast.host-peer-failed",
            "Couldn't start Music Together hosting; the Listen Together room still works",
          ),
        );
        this.#emit();
        return;
      }
      const queue = this.queue ?? this.#makeQueue();
      if (!queue) {
        connection.disconnect();
        if (this.connection === connection) this.connection = undefined;
        this.#emit();
        return;
      }
      this.queue = queue;
      connection.markHost();
      this.profiles = {};
      const me = this.#profile(connection.id);
      this.#putProfile(connection.id, me);
      queue.setOwner(me);
      queue.setVideoList(queue.videoDataFromQueue(), false);
      queue.syncQueueOwner();
      queue.initQueue();
      queue.injection();
      this.#attachHost(connection, queue);
      this.#emit();
    } catch (error) {
      this.#env.log.warn("couldn't start hosting after becoming the room host", error);
      this.#stopPeerHost();
    } finally {
      if (token === this.#promotionToken) this.#promotionRunning = false;
    }
  }
  /** Starts a host or join attempt, ending whatever session or attempt came before. */
  #begin() {
    if (this.connection || this.room) this.stop();
    this.connecting = true;
    this.#emit();
    return ++this.#attempt;
  }

  #end(attempt: number) {
    // A stopped or superseded attempt's `connecting` is no longer its own.
    if (attempt !== this.#attempt) return;
    this.connecting = false;
    this.#emit();
  }

  /**
   * Gives up an attempt that was stopped (or superseded) while it awaited. stop()
   * undid what it had set up by then; the connection may not be the current one.
   */
  #abandon(connection: ConnectionLike) {
    connection.disconnect();
    return false;
  }

  /** Whether a guest's change is refused; the guest then gets the host's queue back. */
  async #refuse(conn: RemotePeer | null) {
    if (!conn || this.permission !== "host-only") return false;
    await this.connection?.broadcast("SYNC_QUEUE", { videoList: this.queue?.videoList ?? [] });
    return true;
  }

  async #onHostEvent(event: ConnectionEventUnion, conn: RemotePeer | null, listener: (event: ConnectionEventUnion) => void) {
    const connection = this.connection!;
    const queue = this.queue!;
    switch (event.type) {
      case "CLEAR_QUEUE":
        if (await this.#refuse(conn)) return;
        queue.clear();
        await connection.broadcast("CLEAR_QUEUE", null);
        this.#publishRoomQueue();
        break;
      case "SET_INDEX":
        if (await this.#refuse(conn)) return;
        if (typeof event.payload?.index !== "number") {
          this.#env.log.warn('received "SET_INDEX" without an index');
          break;
        }
        queue.setIndex(event.payload.index);
        await connection.broadcast("SET_INDEX", { index: event.payload.index });
        break;
      case "ADD_SONGS":
        if (await this.#refuse(conn)) return;
        if (!Array.isArray(event.payload?.videoList)) {
          this.#env.log.warn('received "ADD_SONGS" without a list');
          break;
        }
        await this.#hostAddSongs(event, conn);
        this.#publishRoomQueue();
        break;
      case "REMOVE_SONG":
        if (await this.#refuse(conn)) return;
        if (typeof event.payload?.index !== "number") {
          this.#env.log.warn('received "REMOVE_SONG" without an index');
          break;
        }
        queue.removeVideo(event.payload.index);
        await connection.broadcast("REMOVE_SONG", event.payload);
        this.#publishRoomQueue();
        break;
      case "MOVE_SONG":
        if (await this.#refuse(conn)) return;
        if (typeof event.payload?.fromIndex !== "number" || typeof event.payload?.toIndex !== "number") {
          this.#env.log.warn('received "MOVE_SONG" without indices');
          break;
        }
        queue.moveItem(event.payload.fromIndex, event.payload.toIndex);
        await connection.broadcast("MOVE_SONG", event.payload);
        this.#publishRoomQueue();
        break;
      case "IDENTIFY": {
        const profile = event.payload?.profile;
        if (!conn || !profile || typeof profile !== "object") {
          this.#env.log.warn('received "IDENTIFY" without a profile or connection');
          break;
        }
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.user-connected", "{{name}} joined Music Together", {
            name: profile.name,
          }),
        );
        this.#putProfile(conn.peer, profile);
        break;
      }
      case "SYNC_PROFILE":
        await connection.broadcast("SYNC_PROFILE", { profiles: this.profiles });
        break;
      case "PERMISSION":
        await connection.broadcast("PERMISSION", this.permission);
        break;
      case "SYNC_QUEUE": {
        await connection.broadcast("SYNC_QUEUE", { videoList: queue.videoList });
        // A guest joining mid-track needs the current position too: nothing polls
        // the player any more, so this is its one-shot sync.
        const player = this.#env.player();
        await connection.broadcast("SYNC_PROGRESS", {
          ...(player ? { progress: player.getCurrentTime(), state: player.getPlayerState() } : {}),
          ...this.#indexPayload(),
        });
        break;
      }
      case "SYNC_PROGRESS": {
        const level = conn ? PERMISSION_LEVEL[this.permission] : HOST_LEVEL;
        if (level >= CONTROLS_PLAYER) {
          this.#applyProgress(event.payload);
          // The room relays a guest's action to the host only, so the host has
          // to publish the outcome for the other room guests. A seek uses the
          // requested position: the player applies it asynchronously.
          if (event.payload?.state !== undefined) this.#publishRoomProgress(event.payload.state, event.payload.progress);
          else if (typeof event.payload?.progress === "number") this.#publishRoomSeek(event.payload.progress);
        }
        if (level >= CONTROLS_QUEUE) this.#followIndex(event.payload);
        break;
      }
      case "CONNECTION_CLOSED":
        queue.off(listener);
        break;
      default:
        this.#env.log.warn("unknown event", event);
        break;
    }
  }

  async #hostAddSongs(event: Extract<ConnectionEventUnion, { type: "ADD_SONGS" }>, conn: RemotePeer | null) {
    const connection = this.connection!;
    const queue = this.queue!;
    const videoList = ownedVideos(event.payload.videoList, conn?.peer ?? connection.id);
    const applied = await queue.addVideos(videoList, event.payload.index);
    if (!applied) {
      // The rows could not be resolved here, so inserting them on the peers would
      // leave them with a track the host does not have.
      await connection.broadcast("SYNC_QUEUE", { videoList: queue.videoList });
      return;
    }
    await connection.broadcast("ADD_SONGS", { ...event.payload, videoList }, event.after);
    const after = event.after?.at(0);
    if (after?.type === "SET_INDEX") queue.setIndex(after.payload.index);
  }

  /** Selects the queue item another side is playing. */
  #followIndex(payload: ConnectionEventMap["SYNC_PROGRESS"]) {
    const queue = this.queue!;
    if (typeof payload?.index === "number" && queue.selectedIndex !== payload.index) queue.setIndex(payload.index);
  }

  #applyProgress(payload: { progress?: number; state?: number } | undefined) {
    const player = this.#env.player();
    if (!player) return;
    if (typeof payload?.progress === "number" && Math.abs(payload.progress - player.getCurrentTime()) > SEEK_TOLERANCE_S) {
      player.seekTo(payload.progress);
    }
    if (player.getPlayerState() !== payload?.state) {
      if (payload?.state === PAUSED) player.pauseVideo();
      if (payload?.state === PLAYING) player.playVideo();
    }
  }

  /** The current queue row as a `SYNC_PROGRESS` fragment; no row omits the index. */
  #indexPayload(): { index?: number } {
    const index = this.queue?.selectedIndex ?? -1;
    return index >= 0 ? { index } : {};
  }

  /** Joins a session: an eight-character room code/invitation link, or a PeerJS host id. */
  async join(target: string) {
    const code = roomCodeFromInput(target);
    if (code) return this.#joinRoom(code);
    return this.#joinPeer(target);
  }

  /** Joins a Listen Together room by its eight-character code. */
  async #joinRoom(code: string) {
    const attempt = this.#begin();
    const failed = () => this.#fail(this.#env.t("plugins.music-together.toast.join-failed", "Failed to join Music Together"));
    try {
      const room = this.#createRoom();
      if (!room) return failed();
      this.room = room;
      this.#emit();
      const queue = this.#makeQueue();
      if (!queue) {
        room.close();
        return failed();
      }
      this.queue = queue;
      queue.injection();
      queue.setReorderLocked(true);
      // The host owns the room's playback; a guest only follows it. Local YTM
      // edits stay swallowed by injection instead of being sent as actions
      // the server rejects.

      await withTimeout(room.connect(), CONNECT_TIMEOUT_MS);
      if (attempt !== this.#attempt) return this.#abandonRoom(room);
      // Joining waits for the host's decision: Metrolist keeps the request
      // pending, so there is no timeout here. Cancel with stop().
      this.pendingCode = code;
      this.#emit();
      const state = await room.joinRoom(code, this.#displayName());
      if (attempt !== this.#attempt) return this.#abandonRoom(room);
      queue.setOwner(this.#profile(room.userId ?? "guest"));
      queue.initQueue();
      // The host owns the room's playback; lock local controls before applying it.
      await this.#lockControls();
      this.#applyRoomSnapshot(state);
      return true;
    } catch (error) {
      // Cancel (or another attempt) stopped the room; that is not a failure.
      if (attempt !== this.#attempt) return false;
      this.#env.log.warn("couldn't join the Listen Together room", error);
      const reason = error instanceof Error ? error.message.trim() : "";
      const detail = reason.includes("timed out")
        ? this.#env.t("plugins.music-together.toast.listen-together-join-timeout", "the host didn't approve in time")
        : reason;
      return this.#fail(
        detail
          ? this.#env.t("plugins.music-together.toast.listen-together-join-failed", "Couldn't join the Listen Together room: {{reason}}", {
              reason: detail,
            })
          : this.#env.t("plugins.music-together.toast.join-failed", "Failed to join Music Together"),
      );
    } finally {
      this.pendingCode = "";
      this.#end(attempt);
    }
  }

  /** Opens a metroserver room beside the PeerJS session; failure leaves the session running. */
  async #hostRoom() {
    if (this.room) return;
    const room = this.#createRoom();
    if (!room) return;
    this.room = room;
    this.#emit();
    try {
      await withTimeout(room.connect(), CONNECT_TIMEOUT_MS);
      if (this.room !== room) {
        this.#abandonRoom(room);
        return;
      }
      await withTimeout(room.createRoom(this.#displayName()), CONNECT_TIMEOUT_MS);
      if (this.room !== room) {
        this.#abandonRoom(room);
        return;
      }
      // The first guest sees the current track and queue; join_approved also carries them.
      this.#publishRoomTrack();
      this.#publishRoomQueue();
      this.#publishRoomVolume(undefined, true);
      this.#emit();
    } catch (error) {
      this.#env.log.warn("couldn't host the Listen Together room", error);
      this.#abandonRoom(room);
      this.#env.toast(
        this.#env.t(
          "plugins.music-together.toast.listen-together-host-failed",
          "Couldn't open the Listen Together room; Music Together still works",
        ),
      );
    }
  }

  #createRoom(): RoomLike | undefined {
    const create = this.#env.createRoom;
    if (!create) return undefined;
    let room: RoomLike | undefined;
    const events = this.#roomEvents(() => room);
    room = create(events, () => this.#guestPlayback());
    return room;
  }

  #roomEvents(current: () => RoomLike | undefined): Partial<RoomEvents> {
    return {
      state: () => this.#emit(),
      // Joins, leaves and disconnects do not touch the room's state: the server
      // already sends the live snapshot in join_approved.
      members: () => this.#emit(),
      room: (state) => {
        const room = current();
        if (!room || this.room !== room) return;
        if (!room.isHost) {
          this.#latestRoomRevision = 0;
          this.#applyRoomSnapshot(state);
          return;
        }
        // A reconnect can promote us back from guest; release the guest lock first.
        if (this.#controlLock.length > 0) {
          this.#unlockControls();
          this.queue?.setReorderLocked(false);
        }
        this.#onRoomReconnected(state);
        // No-op when this window already hosts PeerJS.
        void this.#hostPeerAfterPromotion(room);
      },
      joinRequest: (request) => {
        if (this.room !== current()) return;
        this.joinRequests = [...this.joinRequests.filter((entry) => entry.userId !== request.userId), request];
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.join-request", "{{name}} wants to join Listen Together", {
            name: request.username,
          }),
        );
        this.#emit();
      },
      playback: (action, from) => {
        if (this.room !== current()) return;
        if (from === "guest") void this.#onRoomGuestAction(action);
        else this.#onRoomPlayback(action);
      },
      sync: (state) => {
        const room = current();
        if (room && this.room === room && !room.isHost) this.#applyRoomSync(state);
      },
      kicked: (reason) => {
        if (this.room !== current()) return;
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.listen-together-kicked", "Removed from the Listen Together room: {{reason}}", {
            reason: reason || this.#env.t("plugins.music-together.toast.listen-together-kicked-default", "kicked by the host"),
          }),
        );
        this.stop();
      },
      hostChanged: (newHostId, newHostName) => {
        const room = current();
        if (!room || this.room !== room) return;
        if (newHostId !== room.userId) {
          this.#env.toast(
            this.#env.t("plugins.music-together.toast.listen-together-host-changed", "{{name}} is now the Listen Together host", {
              name: newHostName,
            }),
          );
        }
        if (room.isHost) {
          this.#unlockControls();
          this.queue?.setReorderLocked(false);
          this.#becomeRoomHost();
          // A room-only guest has no PeerJS session; become a real host too.
          void this.#hostPeerAfterPromotion(room);
        } else {
          this.#stopPeerHost();
          void this.#lockControls();
          this.queue?.setReorderLocked(true);
        }
        this.#emit();
      },
      serverRestarting: (etaMs) => {
        this.#env.toast(
          this.#env.t(
            "plugins.music-together.toast.listen-together-restarting",
            "The Listen Together server is restarting in {{seconds}} s",
            {
              seconds: Math.max(0, Math.round(etaMs / 1000)),
            },
          ),
        );
      },
      error: (error) => this.#env.log.warn("Listen Together room error", error),
      drift: (sample) => this.#correctDrift(sample),
      closed: (reason) => {
        if (this.room !== current()) return;
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.listen-together-closed", "Listen Together room closed: {{reason}}", {
            reason,
          }),
        );
        this.#stopRoom();
        this.#emit();
      },
    };
  }

  /** Approves a waiting guest; the server's join_approved carries the live room state. */
  approveJoin(userId: string) {
    this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== userId);
    this.room?.approveJoin(userId);
    this.#emit();
  }

  /** Refuses a waiting guest; it stays out of the room. */
  rejectJoin(userId: string) {
    this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== userId);
    this.room?.rejectJoin(userId);
    this.#emit();
  }

  /** Removes a room member (the server also closes its session). */
  kickUser(userId: string) {
    this.room?.kickUser(userId);
  }

  #stopRoom() {
    const room = this.room;
    this.room = undefined;
    this.queue?.setReorderLocked(false);
    this.#unlockControls();
    this.joinRequests = [];
    this.pendingCode = "";
    this.#roomTracks = [];
    this.#roomWanted = undefined;
    this.#lastRoomTrackId = undefined;
    this.#lastRoomQueueKey = "";
    this.#lastRoomPositionBucket = -1;
    this.#lastRoomVolume = undefined;
    this.#hostSequence = 0;
    this.#latestRoomRevision = 0;
    this.#bufferReadyKey = "";
    this.#roomLastUpdate = 0;
    this.#roomPlaybackRevision = 0;
    room?.leaveRoom();
    this.#emit();
  }

  #abandonRoom(room: RoomLike) {
    room.close();
    if (this.room === room) this.room = undefined;
    this.#emit();
    return false;
  }

  #displayName() {
    // The same name the PeerJS profile shows, so the host is one person on both transports.
    return this.#profile(this.connection?.id ?? "room").name;
  }

  /** The player's current track as the room describes it. */
  #currentTrack(): TrackInfo | null {
    const player = this.#env.player();
    const data = player?.getVideoData();
    if (!data?.video_id) return null;
    const details = player?.getPlayerResponse()?.videoDetails;
    const seconds = Number(details?.lengthSeconds);
    const thumbnail = details?.thumbnail?.thumbnails?.at(-1)?.url;
    return trackInfo({
      videoId: data.video_id,
      title: data.title || data.video_id,
      artist: data.author || "",
      durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : (player?.getDuration() ?? 0),
      ...(thumbnail ? { thumbnail } : {}),
    });
  }

  /** The rows after the current one, as Metrolist publishes them. */
  #roomQueueTracks() {
    return upcomingTracks(this.queue?.trackInfos() ?? [], this.#env.player()?.getVideoData()?.video_id);
  }

  /** A guest's local timeline, for the drift report and desync canary pings. */
  #guestPlayback(): GuestPlaybackSnapshot | undefined {
    if (!this.room || this.room.isHost) return undefined;
    const player = this.#env.player();
    if (!player) return undefined;
    const trackId = player.getVideoData()?.video_id;
    const wanted = this.#roomWanted;
    const state = player.getPlayerState();
    return {
      trackId,
      // The server hashes the canonical upcoming queue, which #roomTracks mirrors
      // exactly; the rendered YTM queue can lag a debounced sync by a frame.
      queue: this.#roomTracks.slice(1),
      isPlaying: state === PLAYING,
      positionMs: Math.max(0, Math.round((player.getCurrentTime() ?? 0) * 1000)),
      settled: wanted?.trackId === trackId && state !== 3,
    };
  }

  /**
   * Host -> room: a new current track and its upcoming queue. The server treats
   * every change_track as a new timeline (position 0, paused), so this must not
   * be used to republish an unchanged track.
   */
  #publishRoomTrack() {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track || track.id === this.#lastRoomTrackId) return;
    const position = Math.max(0, Math.round((this.#env.player()?.getCurrentTime() ?? 0) * 1000));
    const queue = publishableQueue(this.#roomQueueTracks());
    this.#lastRoomTrackId = track.id;
    this.#lastRoomQueueKey = queue.map((entry) => entry.id).join("\n");
    this.#lastRoomPositionBucket = Math.floor(position / ROOM_POSITION_BUCKET_MS);
    // The server owns revisions; a client change_track sends the default 0.
    room.hostPublish(playbackAction(track, position, 0, queue, room.serverTimeNow()));
    // change_track always resets the server to 0/paused; restore the real state
    // immediately instead of waiting for the next player event.
    this.#publishCurrentProgress();
  }

  #publishRoomQueue(force = false) {
    const room = this.room;
    if (!room?.isHost) return;
    const queue = publishableQueue(this.#roomQueueTracks());
    const key = queue.map((entry) => entry.id).join("\n");
    if (!force && key === this.#lastRoomQueueKey) return;
    this.#lastRoomQueueKey = key;
    room.hostPublish(queueAction(queue));
  }

  #nextHostSequence() {
    return ++this.#hostSequence;
  }

  /** Host promotion: announce the new host's instance, then restore its position at once. */
  #becomeRoomHost() {
    if (!this.room?.isHost) return;
    this.#lastRoomTrackId = undefined;
    this.#publishRoomTrack();
    this.#publishRoomQueue();
    this.#publishRoomVolume(undefined, true);
  }

  /** Host -> room: after a reconnect, resume without restarting the same track. */
  #onRoomReconnected(state: RoomState) {
    const room = this.room;
    if (!room?.isHost) return;
    this.#roomLastUpdate = Math.max(this.#roomLastUpdate, state.lastUpdate ?? 0);
    const track = this.#currentTrack();
    if (track && track.id === state.currentTrack?.id) {
      this.#lastRoomTrackId = track.id;
      // Compare the local queue with the server's snapshot, so a host edit made
      // while disconnected is republished and an identical queue is not.
      this.#lastRoomQueueKey = publishableQueue(state.queue ?? [])
        .map((entry) => entry.id)
        .join("\n");
      this.#publishRoomQueue();
      this.#publishRoomVolume(undefined, true);
      this.#publishCurrentProgress();
      return;
    }
    if (!track && state.currentTrack) {
      this.#lastRoomTrackId = state.currentTrack.id;
      this.#publishPauseAt(state.currentTrack.id, state.position);
      return;
    }
    this.#lastRoomTrackId = undefined;
    this.#publishRoomTrack();
    this.#publishRoomQueue();
    this.#publishRoomVolume(undefined, true);
  }

  #publishCurrentProgress() {
    const player = this.#env.player();
    if (!player || !this.#currentTrack()) return;
    const state = player.getPlayerState();
    if (state !== PLAYING && state !== PAUSED) return;
    this.#publishRoomProgress(state, player.getCurrentTime());
  }

  #publishPauseAt(trackId: string, positionMs: number | undefined) {
    const room = this.room;
    if (!room?.isHost) return;
    const capturedAt = room.serverTimeNow();
    room.hostPublish({
      action: "pause",
      trackId,
      position: Math.max(0, Math.round(positionMs ?? 0)),
      hostSequence: this.#nextHostSequence(),
      ...(capturedAt !== undefined ? { capturedAtServerTime: capturedAt } : {}),
    });
  }

  /** Guest: the server measured our position against its timeline; nudge if still fresh. */
  #correctDrift(sample: { positionMs: number; capturedAtServerTime: number; driftMs: number }) {
    const wanted = this.#roomWanted;
    const player = this.#env.player();
    if (!wanted || !player || player.getVideoData()?.video_id !== wanted.trackId) return;
    if (this.room?.isHost || sample.capturedAtServerTime < this.#roomLastUpdate) return;
    this.#roomWanted = {
      ...wanted,
      position: Math.max(0, sample.positionMs - sample.driftMs),
      playing: true,
      effectiveAt: sample.capturedAtServerTime,
    };
    this.#applyRoomWanted(true);
  }

  /** Host -> room: play/pause with the position, so late guests land in the right spot. */
  #publishRoomProgress(state: number, positionSeconds?: number) {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track) return;
    const position =
      typeof positionSeconds === "number"
        ? Math.max(0, Math.round(positionSeconds * 1000))
        : Math.max(0, Math.round((this.#env.player()?.getCurrentTime() ?? 0) * 1000));
    if (state === PLAYING) this.#lastRoomPositionBucket = Math.floor(position / ROOM_POSITION_BUCKET_MS);
    const capturedAt = room.serverTimeNow();
    room.hostPublish({
      action: state === PAUSED ? "pause" : "play",
      trackId: track.id,
      position,
      hostSequence: this.#nextHostSequence(),
      ...(capturedAt !== undefined ? { capturedAtServerTime: capturedAt } : {}),
    });
  }

  /** Host -> room: the host's volume (0..1), for guests that sync it. */
  #publishRoomVolume(volume?: number, force = false) {
    const room = this.room;
    if (!room?.isHost) return;
    const raw = volume ?? this.#env.player()?.getVolume() ?? 0;
    const level = Math.max(0, Math.min(1, raw / 100));
    if (!force && this.#lastRoomVolume !== undefined && Math.abs(level - this.#lastRoomVolume) < 0.01) return;
    this.#lastRoomVolume = level;
    room.hostPublish({ action: "set_volume", volume: level });
  }

  /** Host -> room: a seek to the position a guest asked for. */
  #publishRoomSeek(seconds: number) {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track) return;
    room.hostPublish({
      action: "seek",
      trackId: track.id,
      position: Math.max(0, Math.round(seconds * 1000)),
      hostSequence: this.#nextHostSequence(),
    });
  }

  /** A guest's action from the room, applied by the host through the usual event path. */
  async #onRoomGuestAction(action: PlaybackActionPayload) {
    const room = this.room;
    const queue = this.queue;
    if (!room?.isHost || !queue) return;
    if (this.permission === "host-only") {
      // Nothing changes here; the guest gets the host's queue back instead.
      this.#publishRoomQueue(true);
      return;
    }
    if (action.action === "set_volume") {
      if (typeof action.volume === "number") this.#env.player()?.setVolume(action.volume * 100);
      return;
    }
    const indexOfTrack = (trackId: string | undefined) => queue.videoList.findIndex((video) => video.videoId === trackId);
    const event = guestEvent(action, indexOfTrack, queue.selectedIndex);
    if (!event) return;
    const peer: RemotePeer = { peer: action.originUserId ?? room.userId ?? "room-guest" };
    this.#gate.hold();
    try {
      await this.#onHostEvent(event, peer, () => {});
    } finally {
      this.#gate.release();
    }
  }

  /** The host's publication, applied to this guest's queue and player. */
  #onRoomPlayback(action: PlaybackActionPayload) {
    if (this.room?.isHost) return;
    // The server increments the room revision per action; a late older relay
    // must not overwrite a newer timeline.
    if (action.revision !== undefined && action.revision > 0) {
      if (action.revision < this.#roomPlaybackRevision) return;
      this.#roomPlaybackRevision = action.revision;
    }
    const queue = this.queue;
    switch (action.action) {
      case "change_track": {
        if (!queue) return;
        const track = action.trackInfo ?? (action.trackId ? this.#roomTracks.find((entry) => entry.id === action.trackId) : undefined);
        if (!track) return;
        this.#latestRoomRevision = action.revision ?? 0;
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        // The server resets every change_track to position 0 and paused, and
        // sends the upcoming queue (which may be empty) when it replaces it.
        const canonical = action.replaceQueue === true || (action.revision ?? 0) > 0;
        const player = this.#env.player();
        const already = player?.getVideoData()?.video_id === track.id && this.#roomWanted?.trackId === track.id;
        if (canonical) this.#roomTracks = [track, ...(action.queue ?? [])];
        else if (this.#roomTracks.some((entry) => entry.id === track.id)) {
          this.#roomTracks = this.#roomTracks.map((entry) => (entry.id === track.id ? track : entry));
        } else {
          this.#roomTracks = [...this.#roomTracks, track];
        }
        const videos = roomQueue(this.#roomTracks);
        if (!queue.reorderVideoList(videos)) queue.setVideoList(videos);
        if (!already) {
          const index = this.#roomTracks.findIndex((entry) => entry.id === track.id);
          if (index >= 0) queue.setIndex(index);
        }
        this.#rememberRoomPlayback(track.id, action.position ?? 0, false, action.serverTime);
        this.#applyRoomWanted(true);
        this.#bufferReadyIfLoaded();
        return;
      }
      case "play":
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        this.#wantRoomPlayback(action.trackId, action.position, true, false, action.serverTime);
        return;
      case "pause":
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        this.#wantRoomPlayback(action.trackId, action.position, false, false, action.serverTime);
        return;
      case "seek":
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        this.#wantRoomPlayback(action.trackId, action.position, undefined, true, action.serverTime);
        return;
      case "sync_queue": {
        if (!queue) return;
        const current = this.#roomTracks[0] ? [this.#roomTracks[0]!] : [];
        this.#roomTracks = [...current, ...(action.queue ?? [])];
        const videos = roomQueue(this.#roomTracks);
        // A host reorder is a permutation: apply it with MOVE_ITEM so the
        // current song is not replaced (and buffered) by a full queue sync.
        if (queue.reorderVideoList(videos)) return;
        queue.setVideoList(videos);
        if (current.length) queue.setIndex(0);
        return;
      }
      case "set_volume":
        this.#applyRoomVolume(action.volume);
        return;
      default:
        return;
    }
  }

  #applyRoomSnapshot(state: RoomState | SyncStatePayload) {
    this.#roomLastUpdate = Math.max(this.#roomLastUpdate, state.lastUpdate ?? 0);
    this.#roomPlaybackRevision = Math.max(this.#roomPlaybackRevision, state.revision ?? 0);
    if (state.currentTrack?.id !== this.#roomWanted?.trackId) this.#latestRoomRevision = 0;
    this.#applyRoomVolume(state.volume);
    const tracks = [...(state.currentTrack ? [state.currentTrack] : []), ...(state.queue ?? [])];
    this.#roomTracks = tracks;
    if (state.currentTrack) this.#rememberRoomPlayback(state.currentTrack.id, state.position, state.isPlaying, state.lastUpdate);
    else this.#roomWanted = undefined;
    this.queue?.setVideoList(roomQueue(tracks));
    if (state.currentTrack) {
      this.queue?.setIndex(0);
      this.#applyRoomWanted(true);
      this.#bufferReadyIfLoaded();
    } else {
      this.#pauseRoomGuest();
    }
  }

  /** Tells the server we loaded the room's track; it answers with a seek/play resync. */
  #bufferReadyIfLoaded() {
    const room = this.room;
    const wanted = this.#roomWanted;
    const player = this.#env.player();
    if (!room || room.isHost || !wanted || player?.getVideoData()?.video_id !== wanted.trackId) return;
    const key = `${wanted.trackId}:${this.#latestRoomRevision}`;
    if (key === this.#bufferReadyKey) return;
    this.#bufferReadyKey = key;
    room.bufferReady(wanted.trackId, this.#latestRoomRevision);
  }

  #applyRoomSync(state: SyncStatePayload) {
    // A snapshot older than an action already applied describes a stale timeline.
    const revision = state.revision ?? 0;
    if (revision > 0 && revision < this.#roomPlaybackRevision) return;
    this.#applyRoomSnapshot(state);
  }

  /** Remembers the room's target timeline without touching the player. */
  #rememberRoomPlayback(trackId: string | undefined, position: number | undefined, playing: boolean | undefined, effectiveAt?: number) {
    const current = this.#roomWanted;
    const id = trackId ?? current?.trackId;
    if (!id) return;
    this.#roomWanted = {
      trackId: id,
      position: typeof position === "number" && Number.isFinite(position) ? Math.max(0, position) : (current?.position ?? 0),
      playing: playing ?? current?.playing ?? true,
      effectiveAt: effectiveAt ?? current?.effectiveAt,
    };
  }

  #wantRoomPlayback(
    trackId: string | undefined,
    position: number | undefined,
    playing: boolean | undefined,
    force = false,
    effectiveAt?: number,
  ) {
    this.#rememberRoomPlayback(trackId, position, playing, effectiveAt);
    this.#applyRoomWanted(force);
  }

  /** Applies the remembered timeline once the host's track is the one loaded. */
  #applyRoomWanted(force = false) {
    const player = this.#env.player();
    const wanted = this.#roomWanted;
    if (!player || !wanted) return;
    if ((player.getVideoData()?.video_id ?? "") !== wanted.trackId) return;
    // The server's position is anchored at its server_time; extrapolate the
    // time that passed while the action travelled, as Metrolist's positionAt does.
    const now = this.room?.serverTimeNow();
    const elapsed = wanted.playing && wanted.effectiveAt !== undefined && now !== undefined ? Math.max(0, now - wanted.effectiveAt) : 0;
    const duration = player.getDuration?.() ?? 0;
    const target = wanted.position + elapsed;
    const seconds = Math.max(0, duration > 0 ? Math.min(target, duration * 1000) : target) / 1000;
    this.#allowPlayer += 1;
    this.#gate.hold();
    try {
      if (Math.abs(seconds - player.getCurrentTime()) > (force ? 0.5 : SEEK_TOLERANCE_S)) player.seekTo(seconds);
      if (wanted.playing) {
        if (player.getPlayerState() !== PLAYING) player.playVideo();
      } else if (player.getPlayerState() !== PAUSED) {
        player.pauseVideo();
      }
    } finally {
      this.#gate.release();
      this.#allowPlayer -= 1;
    }
  }

  /**
   * Guest: follow the host's volume when the setting is on. A local mute/zero
   * volume wins, as Metrolist's applyHostVolume does.
   */
  #applyRoomVolume(volume: number | undefined) {
    if (!this.#env.syncHostVolume() || this.room?.isHost) return;
    if (typeof volume !== "number" || !Number.isFinite(volume)) return;
    const player = this.#env.player();
    if (!player || player.getVolume() <= 1) return;
    const level = Math.max(0, Math.min(100, volume * 100));
    if (Math.abs(player.getVolume() - level) < 1) return;
    this.#allowPlayer += 1;
    try {
      this.#env.setVolume(level);
    } finally {
      this.#allowPlayer -= 1;
    }
  }

  /** An empty room pauses the guest without discarding the loaded track. */
  #pauseRoomGuest() {
    const player = this.#env.player();
    if (!player) return;
    this.#allowPlayer += 1;
    try {
      player.pauseVideo();
    } finally {
      this.#allowPlayer -= 1;
    }
  }

  /** Blocks every local playback/queue control; only the host's state may run. */
  async #lockControls() {
    if (this.#controlLock.length) return;
    const player = this.#env.player();
    if (!player) return;
    const generation = ++this.#lockGeneration;
    this.#guardPlayerApi(player, generation);
    const onVideoData = () => {
      this.#applyRoomWanted();
      this.#bufferReadyIfLoaded();
    };
    player.addEventListener("videodatachange", onVideoData);
    // At the end of a track the guest must not replay it locally while the host
    // moves on. Ask for the room state once, then let the host's change_track load.
    let ended = false;
    const onState = () => {
      if (this.room?.isHost) return;
      if (player.getPlayerState() === 0) {
        if (!ended) {
          ended = true;
          this.room?.requestSync();
        }
      } else {
        ended = false;
      }
    };
    player.addEventListener("onStateChange", onState);
    this.#roomWatch = () => {
      player.removeEventListener("videodatachange", onVideoData);
      player.removeEventListener("onStateChange", onState);
    };
    // The slider's own update path sets the value and the audio; block it too.
    const bar = document.querySelector<HTMLElement & { updateVolume: (volume: number) => void }>("ytmusic-player-bar");
    if (bar?.updateVolume) {
      try {
        this.#controlLock.push(
          patchMethod(bar, "updateVolume", (original) => (volume: number) => {
            if (!this.#env.syncHostVolume() || this.#allowPlayer > 0) return original.call(bar, volume);
            // Refuse the local change. Do not write the slider back from inside
            // this event: YTM's slider fires another immediate change, which
            // recursed until the stack overflowed.
            return undefined;
          }),
        );
      } catch (error) {
        this.#env.log.warn("couldn't lock the volume slider", error);
      }
    }
    this.#applyRoomWanted();
    // Shuffle and repeat live on the app's store, not the queue store; drop
    // their actions so the host's order is the only one.
    const app = document.querySelector<StoreApp>("ytmusic-app");
    const freezeOrder = (value: DispatchHost | undefined) => {
      if (!value || typeof value.dispatch !== "function") return;
      const target = value as DispatchHost & { dispatch: Dispatch };
      try {
        this.#controlLock.push(
          patchMethod(target, "dispatch", (original) => (action: { type?: string }) => {
            if (!this.room?.isHost && typeof action?.type === "string" && /SHUFFLE|REPEAT|LOOP|AUTONAV/.test(action.type)) {
              return undefined;
            }
            return original.call(target, action);
          }),
        );
      } catch (error) {
        this.#env.log.warn("couldn't lock the queue order", error);
      }
    };
    freezeOrder(app ?? undefined);
    freezeOrder(app?.ytmusicReduxBehavior?.store?.store);
    // YTM's own UI calls the trusted API object, not the #movie_player proxy.
    const host = document.querySelector<HTMLElement & { resolvePlayerApi?(): Promise<unknown> }>("ytmusic-player");
    if (host?.resolvePlayerApi) {
      try {
        const api = await host.resolvePlayerApi();
        if (generation === this.#lockGeneration) this.#guardPlayerApi(api, generation);
      } catch {
        // The page can replace its player while a room is joining; the element
        // patches above still cover the proxy path.
      }
    }
    this.#emit();
  }

  /** Patches the playback methods on one player API surface. */
  #guardPlayerApi(api: unknown, generation: number) {
    if (!api || (typeof api !== "object" && typeof api !== "function")) return;
    const target = api as Record<string, (...args: unknown[]) => unknown>;
    const guard = (name: string, load: boolean) => {
      if (typeof target[name] !== "function") return;
      try {
        this.#controlLock.push(
          patchMethod(target, name, (original) => (...args: unknown[]) => {
            if (generation !== this.#lockGeneration) return original.apply(api, args);
            if (name === "setVolume" || name === "syncVolume") {
              if (!this.#env.syncHostVolume()) return original.apply(api, args);
              if (this.#allowPlayer > 0) return original.apply(api, args);
              // Refuse the local change; writing it back here re-entered the
              // slider's immediate-change handler until the stack overflowed.
              return undefined;
            }
            if (this.#allowPlayer > 0) return original.apply(api, args);
            const wanted = this.#roomWanted;
            if (load && requestedVideoId(args) === wanted?.trackId) return original.apply(api, args);
            // The media player resets the rate to 1 as part of loading a track.
            if (name === "setPlaybackRate" && args[0] === 1) return original.apply(api, args);
            // Pressing play while the host plays (or pause while it pauses) asks
            // for the state already in force; letting it through keeps YTM's UI
            // and its buffering recovery honest without allowing a desync.
            const sameState = (name === "playVideo" && wanted?.playing) || (name === "pauseVideo" && wanted && !wanted.playing);
            const player = this.#env.player();
            if (sameState && player?.getVideoData()?.video_id === wanted.trackId && player.getPlayerState() !== 0) {
              return original.apply(api, args);
            }
            return undefined;
          }),
        );
      } catch (error) {
        this.#env.log.warn("couldn't lock player method", name, error);
      }
    };
    for (const name of LOCKED_PLAYER_METHODS) guard(name, false);
    for (const name of LOCKED_LOAD_METHODS) guard(name, true);
    // Volume is local unless the guest opted into following the host.
    for (const name of ["setVolume", "syncVolume"] as const) guard(name, false);
  }

  #unlockControls() {
    this.#lockGeneration += 1;
    for (const unlock of this.#controlLock.splice(0)) unlock();
    this.#roomWatch?.();
    this.#roomWatch = undefined;
    this.#roomWanted = undefined;
    this.#allowPlayer = 0;
  }

  /** Joins the PeerJS session hosted under `hostId`. */
  async #joinPeer(hostId: string) {
    const attempt = this.#begin();
    const failed = () => this.#fail(this.#env.t("plugins.music-together.toast.join-failed", "Failed to join Music Together"));
    try {
      const connection = this.#env.createConnection();
      this.connection = connection;
      const ready = await withTimeout(connection.waitForReady(), CONNECT_TIMEOUT_MS).catch(() => null);
      if (attempt !== this.#attempt) return this.#abandon(connection);
      if (!ready) return failed();
      this.profiles = {};
      const id = hostId.trim();
      if (!id) return failed();
      const connected = await withTimeout(connection.connect(id), CONNECT_TIMEOUT_MS).then(
        () => true,
        () => false,
      );
      if (attempt !== this.#attempt) return this.#abandon(connection);
      if (!connected) return failed();
      const queue = this.#makeQueue();
      if (!queue) return failed();
      this.queue = queue;
      connection.onConnections((conn) => {
        if (this.connection !== connection) return;
        if (!conn?.open) {
          this.#env.toast(this.#env.t("plugins.music-together.toast.disconnected", "Music Together disconnected"));
          this.stop();
        }
      });

      // Changes made in this window's YTM go to the host, which applies them for everyone.
      const queueListener = async (event: ConnectionEventUnion) => {
        this.#gate.hold();
        try {
          await this.#sendToHost(connection, event);
        } finally {
          this.#gate.release();
        }
      };
      // The host's changes, applied here.
      const listener = async (event: ConnectionEventUnion) => {
        this.#gate.hold();
        try {
          if (event.type === "CONNECTION_CLOSED") queue.off(queueListener);
          else await this.#applyFromHost(connection, queue, event);
        } finally {
          this.#gate.release();
        }
      };
      connection.on(listener);
      queue.on(queueListener);

      const me = this.#profile(connection.id);
      queue.injection();
      queue.setOwner(me);
      this.#watchSeeks();

      // Stopped while these went out: leave YTM's queue alone and start no sync.
      await connection.broadcast("IDENTIFY", { profile: me });
      if (attempt !== this.#attempt) return this.#abandon(connection);
      await connection.broadcast("SYNC_PROFILE", undefined);
      if (attempt !== this.#attempt) return this.#abandon(connection);
      await connection.broadcast("PERMISSION", undefined);
      if (attempt !== this.#attempt) return this.#abandon(connection);
      queue.clear();
      queue.syncQueueOwner();
      queue.initQueue();
      await connection.broadcast("SYNC_QUEUE", undefined);
      if (attempt !== this.#attempt) return this.#abandon(connection);
      this.#startSync();
      return true;
    } finally {
      this.#end(attempt);
    }
  }

  /** A guest's own queue change, sent to the host. */
  async #sendToHost(connection: ConnectionLike, event: ConnectionEventUnion) {
    switch (event.type) {
      case "CLEAR_QUEUE":
        return connection.broadcast("CLEAR_QUEUE", null);
      case "SET_INDEX":
        return connection.broadcast("SET_INDEX", { index: event.payload.index });
      case "ADD_SONGS":
        return connection.broadcast(
          "ADD_SONGS",
          { ...event.payload, videoList: ownedVideos(event.payload.videoList, connection.id) },
          event.after,
        );
      case "REMOVE_SONG":
        return connection.broadcast("REMOVE_SONG", event.payload);
      case "MOVE_SONG":
        return connection.broadcast("MOVE_SONG", event.payload);
      case "SYNC_PROGRESS":
        if (this.permission === "host-only") return connection.broadcast("SYNC_QUEUE", undefined);
        return connection.broadcast("SYNC_PROGRESS", event.payload);
    }
  }

  /** A change from the host, applied to this guest's queue and player. */
  async #applyFromHost(connection: ConnectionLike, queue: Queue, event: ConnectionEventUnion) {
    switch (event.type) {
      case "CLEAR_QUEUE":
        return queue.clear();
      case "SET_INDEX":
        if (typeof event.payload?.index !== "number") return;
        return queue.setIndex(event.payload.index);
      case "ADD_SONGS": {
        if (!Array.isArray(event.payload?.videoList)) return;
        const videoList = ownedVideos(event.payload.videoList, connection.id);
        await queue.addVideos(videoList, event.payload.index);
        const after = event.after?.at(0);
        if (after?.type === "SET_INDEX") queue.setIndex(after.payload.index);
        return;
      }
      case "REMOVE_SONG":
        if (typeof event.payload?.index !== "number") return;
        return queue.removeVideo(event.payload.index);
      case "MOVE_SONG":
        if (typeof event.payload?.fromIndex !== "number" || typeof event.payload?.toIndex !== "number") return;
        return queue.moveItem(event.payload.fromIndex, event.payload.toIndex);
      case "SYNC_QUEUE":
        if (Array.isArray(event.payload?.videoList)) queue.setVideoList(event.payload.videoList);
        return;
      case "SYNC_PROFILE": {
        const profiles = event.payload?.profiles;
        if (!profiles || typeof profiles !== "object") return;
        for (const [id, profile] of Object.entries(profiles)) if (profile) this.#putProfile(id, profile);
        return;
      }
      case "SYNC_PROGRESS":
        this.#applyProgress(event.payload);
        this.#followIndex(event.payload);
        return;
      case "PERMISSION":
        if (!event.payload || !PERMISSIONS.includes(event.payload)) return;
        this.permission = event.payload;
        this.#toastPermission(this.permission);
        this.#emit();
        return;
      default:
        this.#env.log.warn("unknown event", event);
        return;
    }
  }

  #toastPermission(permission: Permission) {
    this.#env.toast(
      this.#env.t("plugins.music-together.toast.permission-changed", 'Music Together permission changed to "{{permission}}"', {
        permission: this.permissionLabel(permission),
      }),
    );
  }

  /** A guest with full control seeking with YTM's progress bar tells the host. */
  #watchSeeks() {
    const progresses = Array.from(
      document.querySelectorAll<HTMLElement & { _update?: (...args: unknown[]) => void }>("tp-yt-paper-progress"),
    ).filter((el) => {
      // YTM's volume slider contains its own paper-progress track, so a volume
      // drag would be broadcast as a time position and seek the host: only the
      // seek bar may report a seek.
      const slider = el.closest("tp-yt-paper-slider");
      return !slider || slider.id === "progress-bar";
    });
    for (const progress of progresses) {
      const original = progress._update;
      if (!original) continue;
      progress._update = (...args: unknown[]) => {
        const now = args[0];
        const player = this.#env.player();
        const seeked = typeof now === "number" && !!player && Math.abs(now - player.getCurrentTime()) > SEEK_TOLERANCE_S;
        if (this.permission === "all" && seeked) {
          void this.connection?.broadcast("SYNC_PROGRESS", { progress: now, state: player.getPlayerState() });
        }
        original.call(progress, ...args);
      };
      this.#rollback.push(() => (progress._update = original));
    }
  }

  /**
   * The host's position goes out while playing and on every play/pause or seek;
   * guests with control send their own play/pause. Nothing polls the player.
   */
  #startSync() {
    const player = this.#env.player();
    if (!player) return;
    // Play/pause is a state change: report it at once, position included.
    const onState = () => {
      if (this.#gate.active) return;
      const state = player.getPlayerState();
      if (state !== PLAYING && state !== PAUSED) return;
      if (this.connection?.mode === "host" || this.room?.isHost) {
        this.#lastProgressAt = Date.now();
        void this.connection?.broadcast("SYNC_PROGRESS", { progress: player.getCurrentTime(), state, ...this.#indexPayload() });
        this.#publishRoomProgress(state);
        return;
      }
      if (this.connection?.mode === "guest" && this.permission === "all") {
        void this.connection.broadcast("SYNC_PROGRESS", { state });
      }
    };
    // Paused playback reports progress too, but nothing needs syncing then.
    const onProgress = (seconds: number) => {
      if (this.#gate.active) return;
      if (this.connection?.mode !== "host" && !this.room?.isHost) return;
      if (player.getPlayerState() !== PLAYING) return;
      const now = Date.now();
      if (now - this.#lastProgressAt < PROGRESS_INTERVAL_MS) return;
      this.#lastProgressAt = now;
      if (this.connection?.mode === "host") {
        void this.connection.broadcast("SYNC_PROGRESS", { progress: seconds, state: PLAYING, ...this.#indexPayload() });
      }
      const bucket = Math.floor((seconds * 1000) / ROOM_POSITION_BUCKET_MS);
      if (this.room?.isHost && bucket !== this.#lastRoomPositionBucket) {
        this.#lastRoomPositionBucket = bucket;
        this.#publishRoomProgress(PLAYING);
      }
    };
    // The host shares its queue as YTM loads new tracks into it. Autoplay and
    // radio append rows that never arrive as ADD_SONGS, so the rendered list is
    // sent on every track change.
    const onVideoData = (name: string) => {
      if (name !== "dataloaded" && !this.#shareFollowUp) return;
      if ((this.connection?.mode !== "host" && !this.room?.isHost) || !this.queue) return;
      const connection = this.connection;
      const queue = this.queue;
      const videoList = queue.videoDataFromQueue();
      queue.setVideoList(videoList, false);
      queue.syncQueueOwner();
      if (connection?.mode === "host") {
        void connection.broadcast("SYNC_QUEUE", { videoList });
        // `selectedIndex` is -1 when YTM has no current row; sending that
        // would clear the guest's selection, so only a real row is synced.
        const { index } = this.#indexPayload();
        if (index !== undefined) void connection.broadcast("SYNC_PROGRESS", { index });
      }
      if (this.room?.isHost) {
        this.#publishRoomTrack();
        this.#publishRoomQueue();
      }
      this.#shareFollowUp = name === "dataloaded";
    };
    // The host's volume is part of the room; guests may choose to follow it.
    const onVolume = (value: { volume?: number } | number) => {
      if (!this.room?.isHost) return;
      const volume = typeof value === "number" ? value : value?.volume;
      if (typeof volume === "number") this.#publishRoomVolume(volume);
    };
    player.addEventListener("onStateChange", onState);
    player.addEventListener("onVideoProgress", onProgress);
    player.addEventListener("videodatachange", onVideoData);
    player.addEventListener("onVolumeChange", onVolume);
    this.#rollback.push(() => {
      player.removeEventListener("onStateChange", onState);
      player.removeEventListener("onVideoProgress", onProgress);
      player.removeEventListener("videodatachange", onVideoData);
      player.removeEventListener("onVolumeChange", onVolume);
    });
  }

  /** The host changes what guests may do. */
  async setPermission(permission: Permission) {
    this.permission = permission;
    await this.connection?.broadcast("PERMISSION", permission);
    this.#toastPermission(permission);
    this.#emit();
  }

  permissionLabel(permission: Permission) {
    switch (permission) {
      case "host-only":
        return this.#env.t("plugins.music-together.menu.permission.host-only", "Only the host can control playlist and player");
      case "playlist":
        return this.#env.t("plugins.music-together.menu.permission.playlist", "Allow guests to control playlist");
      case "all":
        return this.#env.t("plugins.music-together.menu.permission.all", "Allow guests to control playlist and player");
    }
  }

  stop() {
    this.#attempt++;
    this.connecting = false;
    this.#promotionToken += 1;
    this.#promotionRunning = false;
    this.#hostAttached = undefined;
    this.#hostListener = undefined;
    this.#stopRoom();
    const connection = this.connection;
    this.connection = undefined;
    // Even "disconnected": a host or join still waiting for PeerJS has a Peer that would keep reconnecting.
    connection?.disconnect();
    // A hold or latches from the session must not mute the next one.
    this.#gate.reset();
    this.#lastProgressAt = 0;
    this.#shareFollowUp = false;
    this.queue?.rollbackInjection();
    this.queue?.removeQueueOwner();
    this.queue = undefined;
    for (const rollback of this.#rollback.splice(0)) rollback();
    this.profiles = {};
    this.permission = this.#env.defaultPermission();
    this.#emit();
  }

  #fail(message: string) {
    this.#env.toast(message);
    this.stop();
    return false;
  }
}

/** The video id a load/cue call asks for, from an id, a spec object or a URL. */
function requestedVideoId(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") {
    if (!first.includes("v=")) return first;
    try {
      return new URL(first, "https://example.com").searchParams.get("v") ?? undefined;
    } catch {
      return undefined;
    }
  }
  if (!first || typeof first !== "object") return undefined;
  const spec = first as { videoId?: unknown; video_id?: unknown; url?: unknown };
  if (typeof spec.videoId === "string") return spec.videoId;
  if (typeof spec.video_id === "string") return spec.video_id;
  if (typeof spec.url === "string") {
    try {
      return new URL(spec.url, "https://example.com").searchParams.get("v") ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** A peer's song list with fallen-back owners; rows that are not tracks are dropped. */
function ownedVideos(videoList: readonly VideoData[], ownerId: string): VideoData[] {
  return videoList
    .filter((video): video is VideoData => !!video && typeof video.videoId === "string" && video.videoId.length > 0)
    .map((video) => ({ ...video, ownerId: video.ownerId ?? ownerId }));
}

/** `promise`, or a rejection after `ms`: PeerJS may never open, e.g. without a signalling server. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
