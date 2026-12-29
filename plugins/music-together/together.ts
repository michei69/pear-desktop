// Music Together session logic: hosting and joining over PeerJS, with YTM's own
// queue shared (queue.ts). The wire format stays compatible with other clients.

import type { DataConnection } from "peerjs";
import type { Logger, YTPlayerApi } from "@pear/sdk";
import { patchMethod } from "@pear/sdk/util";
import type { Translate } from "@pear/sdk/i18n";
import type { ConnectionLike } from "./connection.ts";
import { createIgnoreGate } from "./ignore-gate.ts";
import { roomCodeFromInput, roomInviteLink } from "./listen-together/invitation.ts";
import { playbackAction, publishableQueue, queueAction, roomQueue, trackInfo, upcomingTracks } from "./listen-together/mapping.ts";
import { reconcileHostQueue, upcomingAfter } from "./listen-together/queue.ts";
import type { PlaybackActionPayload, RoomState, SyncStatePayload, TrackInfo, UserInfo } from "./listen-together/protocol.ts";
import type { ConnectionState, GuestPlaybackSnapshot, RoomEvents, SuggestionDecision } from "./listen-together/room.ts";
import type { PersistedRoomSession, RoomSessionStore } from "./listen-together/session-store.ts";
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

/** The parts of a metroserver room the session drives (a fake one in tests). */
export interface RoomLike {
  readonly state: ConnectionState;
  readonly roomCode: string | undefined;
  readonly userId: string | undefined;
  readonly isHost: boolean;
  readonly users: UserInfo[];
  readonly serverFeatures?: readonly string[];
  connect(): Promise<void>;
  createRoom(username: string): Promise<{ roomCode: string; userId: string; sessionToken: string }>;
  joinRoom(roomCode: string, username: string): Promise<RoomState>;
  resume(sessionToken: string, roomCode?: string): Promise<RoomState>;
  approveJoin(userId: string): void;
  rejectJoin(userId: string, reason?: string): void;
  kickUser(userId: string, reason?: string): void;
  hostPublish(action: PlaybackActionPayload): void;
  suggestTrack(trackInfo: TrackInfo): boolean;
  approveSuggestion(suggestionId: string): boolean;
  rejectSuggestion(suggestionId: string, reason?: string): boolean;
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

/** A guest's song suggestion waiting for the host's decision. */
export interface PendingSuggestion {
  id: string;
  fromUserId: string;
  fromUsername: string;
  trackInfo: TrackInfo;
}

/** A guest's song suggestion sent to the server, waiting for an outcome. */
export interface SubmittedSuggestion {
  id: string;
  trackInfo: TrackInfo;
}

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
  /** Whether room join requests are approved automatically. Default off. */
  autoApproveJoins?(): boolean;
  /** Whether song suggestions are approved automatically. Default off. */
  autoApproveSuggestions?(): boolean;
  /** Usernames blocked from joining rooms (case-insensitive). */
  blockedUsers?(): readonly string[];
  /** Host-backed secure storage for an opted-in Listen Together room session. */
  roomSession?: RoomSessionStore;
  /** The server URL currently configured for new sessions. */
  roomServerUrl?(): string;
  /** Whether the user opted into remembering the Listen Together room across restarts. */
  rememberRoomSession?(): boolean;
  /** Sets the volume through YTM's UI path, so the slider follows. */
  setVolume(volume: number): void;
  log: Pick<Logger, "warn" | "error">;
}

export type Mode = "disconnected" | "host" | "guest";

/** Metrolist's rejection reasons for the Listen Together protocol. */
const BLOCKED_BY_HOST = "blocked_by_host";
const USER_IS_BLOCKED = "user_is_blocked";

/** Seeks closer than this are left alone. */
const SEEK_TOLERANCE_S = 3;
/** The player reports progress several times a second; a 1 s cadence is plenty to notice drift. */
const PROGRESS_INTERVAL_MS = 1000;
const PLAYING = 1;
const PAUSED = 2;
const CUED = 5;
const readyForPlayback = (state: number) => state === PLAYING || state === PAUSED || state === CUED;
/** How long hosting or joining waits for PeerJS (signalling server, then the host) before failing. */
const CONNECT_TIMEOUT_MS = 20_000;

/** What a guest's SYNC_PROGRESS may change on the host; the host's own changes rank above all. */
const PERMISSION_LEVEL: Record<Permission, number> = { "host-only": 0, playlist: 1, all: 2 };
const HOST_LEVEL = 3;
const CONTROLS_QUEUE = 1;
const CONTROLS_PLAYER = 2;
/** Metrolist publishes the playing position on a 3 s bucket, not every second. */
const ROOM_POSITION_BUCKET_MS = 3_000;
/** A guest that never receives buffer_complete asks for a fresh snapshot after this long. */
const ROOM_BARRIER_TIMEOUT_MS = 25_000;
/** Drift under 50 ms is left alone; above 750 ms, or while paused/unsynced, seek instead of nudging. */
const DRIFT_NONE_MS = 50;
const DRIFT_SEEK_MS = 750;
const DRIFT_MAX_SPEED_DELTA = 0.015;
const DRIFT_MAX_DURATION_MS = 60_000;
const DRIFT_TICK_MS = 100;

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
  /** Host: song suggestions waiting for a decision. */
  pendingSuggestions: PendingSuggestion[] = [];
  /** Guest: song suggestions sent to the host, until the server confirms an outcome. */
  submittedSuggestions: SubmittedSuggestion[] = [];
  /** Host: suggestion decisions sent and awaiting the server's acknowledgement. */
  suggestionDecisions: Record<string, SuggestionDecision> = {};
  /** The room code a join is waiting on for the host's approval, empty otherwise. */
  pendingCode = "";
  queue: Queue | undefined;
  permission: Permission;
  profiles: Record<string, Profile> = {};
  /** Hosting or joining is under way. */
  connecting = false;
  /** Guest queue and the last upcoming queue shared with the server as host. */
  #roomTracks: TrackInfo[] = [];
  #roomIndex = -1;
  #publishedQueue: TrackInfo[] = [];
  #pendingQueueKeys: string[] = [];
  /** The room's current track and timeline, applied once that track has loaded. */
  #roomWanted: { trackId: string; position: number; playing: boolean; effectiveAt: number | undefined } | undefined;
  #endedTrack: { id: string; durationMs: number } | undefined;
  /** A change_track load waiting for buffer_complete; play/pause/seek update it meanwhile. */
  #roomBarrier: { trackId: string; revision: number; ready: boolean } | undefined;
  #roomBarrierTimer: ReturnType<typeof setTimeout> | undefined;
  /** A soft drift correction currently nudging playback speed, and its generation. */
  #driftTimer: ReturnType<typeof setTimeout> | undefined;
  #driftGeneration = 0;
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
  #seekWatch: (() => void) | undefined;
  /** Set around the plugin's own player calls, which must pass the lock. */
  #allowPlayer = 0;
  #lastRoomTrackId: string | undefined;
  #lastRoomTrackIndex = -1;
  #lastRoomQueueKey = "";
  #lastRoomPositionBucket = -1;
  #lastRoomPositionMs = -1;
  #lastRoomVolume: number | undefined;
  /** Monotonic host observation counter; the server drops older play/pause/seek actions. */
  #hostSequence = 0;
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
  /** Members already kicked for being blocked, so member updates do not repeat the kick. */
  #kickedBlocked = new Set<string>();
  /** Guest: suggestions not yet confirmed, retried after reconnect when the server supports it. */
  #outgoingSuggestions = new Map<string, TrackInfo>();
  /** Host: suggestions being auto-approved, for the confirmation notice after ACK. */
  #autoApprovingSuggestions = new Map<string, PendingSuggestion>();
  /** The room session's token is only held in memory while a room is active. */
  #rememberedSession: PersistedRoomSession | undefined;
  /** Serializes secure-store writes so a late save cannot overtake an explicit clear. */
  #sessionWrites: Promise<void> = Promise.resolve();
  /** Suppresses room events until resume() has installed the guest lock or host sync. */
  #resuming = false;
  #lastServerUrl: string | undefined;
  /** Bumped by every host, join and stop: an attempt that sees another number was stopped or superseded. */
  #attempt = 0;

  constructor(env: TogetherEnvironment) {
    this.#env = env;
    this.permission = env.defaultPermission();
    this.#lastServerUrl = env.roomServerUrl?.();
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

  /** Whether this window can suggest tracks to the room's host. */
  get canSuggest() {
    return !!this.room?.roomCode && !this.room.isHost;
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
      const profile = getDefaultProfile(id, Date.now().toString(), name || undefined);
      this.#me = { handleId: profile.handleId, name: profile.name, thumbnail: profile.thumbnail };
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
    return new Queue({ queue: element, getProfile: (id) => this.profileFor(id), t: this.#env.t, log: this.#env.log });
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
          name: this.profiles[conn.peer]?.name || this.#env.t("plugins.music-together.ui.unknown-user", "Someone"),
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
        this.#publishRoomQueue(this.#publishRoomStopped());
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
        this.#publishRoomQueue(this.#publishRoomStopped());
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
          // Relay a permitted PeerJS edit to the room using the requested
          // position: the player applies it asynchronously.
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

  /** Restores an opted-in Listen Together room session saved securely on this device. */
  async resume(): Promise<boolean> {
    if (!this.#rememberRoomSession() || !this.#env.roomSession) return false;
    if (this.connection || this.room || this.connecting) return false;
    const serverUrl = this.#env.roomServerUrl?.();
    if (!serverUrl) return false;
    const attempt = this.#attempt;
    let session: PersistedRoomSession | null;
    try {
      session = await this.#env.roomSession.load(serverUrl);
    } catch (error) {
      this.#env.log.warn("couldn't load the Listen Together room session", error);
      return false;
    }
    if (attempt !== this.#attempt) return false;
    if ((this.#env.roomServerUrl?.() ?? serverUrl) !== serverUrl) {
      this.#clearRoomSession();
      return false;
    }
    if (!session || session.serverUrl !== serverUrl || !this.#rememberRoomSession()) return false;
    if (this.connection || this.room || this.connecting) return false;
    return this.#resumeRoom(session);
  }

  /** Applies a change to the remember-session opt-in or server while connected. */
  rememberRoomSessionChanged() {
    const currentServer = this.#env.roomServerUrl?.();
    const serverChanged = this.#lastServerUrl !== undefined && currentServer !== undefined && this.#lastServerUrl !== currentServer;
    if (currentServer !== undefined) this.#lastServerUrl = currentServer;
    if (
      !this.#rememberRoomSession() ||
      serverChanged ||
      (this.#rememberedSession && currentServer !== undefined && this.#rememberedSession.serverUrl !== currentServer)
    ) {
      this.#clearRoomSession();
      return;
    }
    if (this.#rememberedSession) this.#persistRememberedSession();
  }

  async #resumeRoom(session: PersistedRoomSession) {
    const attempt = this.#begin();
    let room: RoomLike | undefined;
    try {
      room = this.#createRoom();
      if (!room) return false;
      this.room = room;
      this.#rememberedSession = { ...session };
      this.#emit();
      const queue = this.#makeQueue();
      if (!queue) return this.#abandonRoom(room);
      this.queue = queue;
      queue.injection();
      this.#resuming = true;
      const state = await room.resume(session.sessionToken, session.roomCode);
      this.#resuming = false;
      if (attempt !== this.#attempt) return this.#abandonRoom(room);
      queue.setOwner(this.#profile(room.userId ?? "guest"));
      queue.initQueue();
      this.#roomPlaybackRevision = state.revision;
      this.#roomLastUpdate = Math.max(this.#roomLastUpdate, state.lastUpdate ?? 0);
      this.#pendingQueueKeys = [];
      if (room.isHost) {
        queue.setReorderLocked(false);
        this.#onRoomReconnected(state);
        this.applyBlocklist();
        void this.#hostPeerAfterPromotion(room);
      } else {
        queue.setReorderLocked(true);
        const locked = this.#lockControls();
        this.#applyRoomSnapshot(state);
        await locked;
      }
      if (attempt !== this.#attempt) return false;
      this.#emit();
      return this.room === room;
    } catch (error) {
      this.#resuming = false;
      if (attempt !== this.#attempt) return false;
      // A terminal server error closed the room and emitted closed, which already
      // forgot the stored session and toasted the reason.
      if (!room || this.room !== room) {
        this.#stop(false, false);
        return false;
      }
      this.#env.log.warn("couldn't restore the Listen Together room", error);
      return this.#fail(
        this.#env.t("plugins.music-together.toast.listen-together-restore-failed", "Couldn't restore the Listen Together room"),
        false,
        false,
      );
    } finally {
      this.#resuming = false;
      this.#end(attempt);
    }
  }

  #rememberRoomSession() {
    return !!this.#env.roomSession && (this.#env.rememberRoomSession?.() ?? true);
  }

  #queueSessionWrite(operation: () => void | Promise<void>) {
    const run = async () => {
      try {
        await operation();
      } catch (error) {
        this.#env.log.warn("couldn't update the Listen Together room session", error);
      }
    };
    this.#sessionWrites = this.#sessionWrites.then(run, run);
  }

  #persistRememberedSession() {
    const store = this.#env.roomSession;
    const session = this.#rememberedSession;
    if (!store || !session || !this.#rememberRoomSession()) return;
    const currentServer = this.#env.roomServerUrl?.();
    if (currentServer !== undefined && currentServer !== session.serverUrl) {
      this.#clearRoomSession();
      return;
    }
    this.#queueSessionWrite(() => store.save({ ...session }));
  }

  #clearRoomSession() {
    this.#rememberedSession = undefined;
    const store = this.#env.roomSession;
    if (!store) return;
    this.#queueSessionWrite(() => store.clear());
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
      // Lock local controls before applying the host's timeline.
      // The player proxy is guarded synchronously. Apply before awaiting the
      // secondary API so a relay during that lookup can't overtake the snapshot.
      const locked = this.#lockControls();
      this.#applyRoomSnapshot(state);
      await locked;
      return attempt === this.#attempt && this.room === room;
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
      if (attempt === this.#attempt) this.pendingCode = "";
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
      this.#watchSeeks();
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
      state: (state) => {
        if (this.room !== current()) return;
        if (state === "reconnecting") {
          // Acknowledgements for the old socket cannot arrive. Allow retry.
          this.suggestionDecisions = {};
          this.#autoApprovingSuggestions.clear();
        }
        this.#emit();
      },
      session: (session) => {
        if (this.room !== current()) return;
        this.#rememberedSession = {
          serverUrl: session.serverUrl,
          roomCode: session.roomCode,
          sessionToken: session.sessionToken,
        };
        this.#persistRememberedSession();
      },
      // Joins, leaves and disconnects do not touch the room's state: the server
      // already sends the live snapshot in join_approved.
      members: () => {
        this.#kickBlockedMembers();
        this.#emit();
      },
      room: (state) => {
        const room = current();
        if (!room || this.room !== room) return;
        if (this.#resuming) return;
        // joinRoom applies the initial snapshot once controls are locked.
        if (this.pendingCode) return;
        // A reauthenticated session starts from the server's own baseline.
        this.#roomPlaybackRevision = state.revision;
        this.#roomLastUpdate = state.lastUpdate;
        this.#pendingQueueKeys = [];
        if (!room.isHost) {
          this.joinRequests = [];
          this.pendingSuggestions = [];
          if (this.connection) this.#stopPeerHost();
          this.queue?.setReorderLocked(true);
          void this.#lockControls();
          this.#clearRoomBarrier();
          this.#applyRoomSnapshot(state);
          this.#resendOutgoingSuggestions();
          return;
        }
        // A reconnect can promote us back from guest; release the guest lock first.
        this.#unlockControls();
        this.queue?.setReorderLocked(false);
        this.#onRoomReconnected(state);
        this.applyBlocklist();
        // No-op when this window already hosts PeerJS.
        void this.#hostPeerAfterPromotion(room);
      },
      joinRequest: (request) => {
        const room = current();
        if (!room?.isHost || this.room !== room) return;
        if (this.#isBlocked(request.username)) {
          this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== request.userId);
          room.rejectJoin(request.userId, USER_IS_BLOCKED);
          this.#emit();
          return;
        }
        if (this.#env.autoApproveJoins?.() ?? false) {
          this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== request.userId);
          room.approveJoin(request.userId);
          this.#emit();
          return;
        }
        this.joinRequests = [...this.joinRequests.filter((entry) => entry.userId !== request.userId), request];
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.join-request", "{{name}} wants to join Listen Together", {
            name: request.username,
          }),
        );
        this.#emit();
      },
      suggestionSubmitted: (suggestion) => {
        const room = current();
        if (!room || this.room !== room || room.isHost) return;
        this.#outgoingSuggestions.delete(suggestion.trackInfo.id);
        this.submittedSuggestions = [
          ...this.submittedSuggestions.filter(
            (entry) => entry.id !== suggestion.suggestionId && entry.trackInfo.id !== suggestion.trackInfo.id,
          ),
          { id: suggestion.suggestionId, trackInfo: suggestion.trackInfo },
        ];
        this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-submitted", "Suggestion sent to the host"));
        this.#emit();
      },
      suggestionReceived: (suggestion) => {
        const room = current();
        if (!room || this.room !== room || !room.isHost) return;
        if (this.#isBlocked(suggestion.fromUsername)) {
          room.rejectSuggestion(suggestion.suggestionId, USER_IS_BLOCKED);
          return;
        }
        const pending: PendingSuggestion = {
          id: suggestion.suggestionId,
          fromUserId: suggestion.fromUserId,
          fromUsername: suggestion.fromUsername,
          trackInfo: suggestion.trackInfo,
        };
        this.pendingSuggestions = [...this.pendingSuggestions.filter((entry) => entry.id !== pending.id), pending];
        if (this.#env.autoApproveSuggestions?.()) {
          this.#autoApprovingSuggestions.set(pending.id, pending);
          if (!this.approveSuggestion(pending.id)) {
            this.#autoApprovingSuggestions.delete(pending.id);
            this.#emit();
          }
          return;
        }
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.suggestion-received", "{{name}} suggested {{title}}", {
            name: suggestion.fromUsername,
            title: suggestion.trackInfo.title,
          }),
        );
        this.#emit();
      },
      suggestionApproved: (suggestion) => {
        const room = current();
        if (!room || this.room !== room) return;
        const submitted = this.submittedSuggestions.find((entry) => entry.id === suggestion.suggestionId);
        if (submitted) {
          this.#outgoingSuggestions.delete(submitted.trackInfo.id);
          this.submittedSuggestions = this.submittedSuggestions.filter((entry) => entry.id !== suggestion.suggestionId);
          this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-approved", "Your song suggestion was approved"));
        }
        this.#outgoingSuggestions.delete(suggestion.trackInfo.id);
        const auto = this.#autoApprovingSuggestions.get(suggestion.suggestionId);
        this.#autoApprovingSuggestions.delete(suggestion.suggestionId);
        this.#finishSuggestion(suggestion.suggestionId);
        if (auto && room.isHost) {
          this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-auto-approved", "Song suggestion auto-approved"));
        }
        this.#emit();
      },
      suggestionRejected: (suggestion) => {
        const room = current();
        if (!room || this.room !== room) return;
        this.#autoApprovingSuggestions.delete(suggestion.suggestionId);
        const submitted = this.submittedSuggestions.find((entry) => entry.id === suggestion.suggestionId);
        if (submitted) {
          this.#outgoingSuggestions.delete(submitted.trackInfo.id);
          this.submittedSuggestions = this.submittedSuggestions.filter((entry) => entry.id !== suggestion.suggestionId);
          this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-rejected", "Your song suggestion was rejected"));
        }
        this.#finishSuggestion(suggestion.suggestionId);
        this.#emit();
      },
      suggestionAck: (ack) => {
        const room = current();
        if (!room || this.room !== room) return;
        const auto = ack.action === "approve" ? this.#autoApprovingSuggestions.get(ack.suggestionId) : undefined;
        this.#autoApprovingSuggestions.delete(ack.suggestionId);
        this.#finishSuggestion(ack.suggestionId);
        if (auto && room.isHost) {
          this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-auto-approved", "Song suggestion auto-approved"));
        }
        this.#emit();
      },
      suggestionError: (failure) => {
        const room = current();
        if (!room || this.room !== room) return;
        if (failure.action === "suggest") {
          this.#outgoingSuggestions.delete(failure.trackId);
          if (failure.code === "duplicate_suggestion") {
            this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-submitted", "Suggestion sent to the host"));
          } else {
            this.#env.toast(
              this.#env.t("plugins.music-together.toast.suggestion-failed", "Couldn't send song suggestion: {{reason}}", {
                reason: failure.message || failure.code,
              }),
            );
          }
          this.#emit();
          return;
        }
        this.#autoApprovingSuggestions.delete(failure.suggestionId);
        if (failure.code === "suggestion_not_found") {
          this.#finishSuggestion(failure.suggestionId);
        } else {
          if (this.suggestionDecisions[failure.suggestionId]) {
            const decisions = { ...this.suggestionDecisions };
            delete decisions[failure.suggestionId];
            this.suggestionDecisions = decisions;
          }
          this.#env.toast(
            failure.action === "approve"
              ? this.#env.t("plugins.music-together.toast.suggestion-approve-failed", "Couldn't approve song suggestion: {{reason}}", {
                  reason: failure.message || failure.code,
                })
              : this.#env.t("plugins.music-together.toast.suggestion-reject-failed", "Couldn't reject song suggestion: {{reason}}", {
                  reason: failure.message || failure.code,
                }),
          );
        }
        this.#emit();
      },
      playback: (action, from) => {
        if (this.room !== current()) return;
        if (from === "host") this.#onRoomPlayback(action);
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
        this.joinRequests = [];
        this.#clearSuggestions();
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
      bufferWait: ({ trackId }) => {
        if (this.room === current() && this.#roomBarrier?.trackId === trackId) this.#bufferReadyIfLoaded();
      },
      bufferComplete: (payload) => {
        if (this.room !== current()) return;
        this.#completeRoomBarrier(payload.trackId);
      },
      drift: (sample) => this.#correctDrift(sample),
      closed: (reason) => {
        if (this.room !== current()) return;
        this.#env.toast(
          this.#env.t("plugins.music-together.toast.listen-together-closed", "Listen Together room closed: {{reason}}", {
            reason,
          }),
        );
        this.#clearRoomSession();
        if (this.connection?.mode === "host") {
          this.#stopRoom();
          this.#emit();
        } else this.stop();
      },
    };
  }

  /** Whether a username is on the host's blocklist. */
  #isBlocked(username: string): boolean {
    const name = username.trim().toLowerCase();
    return !!name && !!this.#env.blockedUsers?.().some((entry) => entry.trim().toLowerCase() === name);
  }

  /** Applies the blocklist to pending requests and current room members (Metrolist's blockUser). */
  applyBlocklist() {
    const room = this.room;
    if (!room?.isHost) return;
    for (const entry of this.joinRequests) {
      if (this.#isBlocked(entry.username)) this.rejectJoin(entry.userId, USER_IS_BLOCKED);
    }
    for (const entry of this.pendingSuggestions) {
      if (this.#isBlocked(entry.fromUsername)) this.rejectSuggestion(entry.id, USER_IS_BLOCKED);
    }
    this.#kickBlockedMembers();
  }

  #kickBlockedMembers() {
    const room = this.room;
    if (!room?.isHost) return;
    const blocked = new Set<string>();
    for (const member of room.users) {
      if (member.isHost || member.userId === room.userId || !this.#isBlocked(member.username)) continue;
      blocked.add(member.userId);
      if (this.#kickedBlocked.has(member.userId)) continue;
      this.#kickedBlocked.add(member.userId);
      room.kickUser(member.userId, BLOCKED_BY_HOST);
    }
    for (const id of this.#kickedBlocked) {
      if (!blocked.has(id)) this.#kickedBlocked.delete(id);
    }
  }

  /** Approves a waiting guest; the server's join_approved carries the live room state. */
  approveJoin(userId: string) {
    this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== userId);
    this.room?.approveJoin(userId);
    this.#emit();
  }

  /** Refuses a waiting guest; it stays out of the room. */
  rejectJoin(userId: string, reason?: string) {
    this.joinRequests = this.joinRequests.filter((entry) => entry.userId !== userId);
    this.room?.rejectJoin(userId, reason);
    this.#emit();
  }

  /** Removes a room member (the server also closes its session). */
  kickUser(userId: string, reason?: string) {
    this.room?.kickUser(userId, reason);
  }

  /** Guest: sends a track suggestion to the host. Repeated taps coalesce until it is confirmed. */
  suggestTrack(track: TrackInfo): boolean {
    const room = this.room;
    if (!room?.roomCode || room.isHost || !track.id) return false;
    if (this.#outgoingSuggestions.has(track.id)) return true;
    this.#outgoingSuggestions.set(track.id, track);
    const retries = room.serverFeatures?.includes("suggestion_ack") ?? false;
    const sent = room.suggestTrack(track);
    if (!retries) {
      this.#outgoingSuggestions.delete(track.id);
      if (sent) this.#env.toast(this.#env.t("plugins.music-together.toast.suggestion-submitted", "Suggestion sent to the host"));
    }
    return sent;
  }

  /** Host: approves a waiting suggestion. With request ids the row stays until the server ACKs. */
  approveSuggestion(suggestionId: string): boolean {
    return this.#decideSuggestion(suggestionId, "approve");
  }

  /** Host: rejects a waiting suggestion. With request ids the row stays until the server ACKs. */
  rejectSuggestion(suggestionId: string, reason?: string): boolean {
    return this.#decideSuggestion(suggestionId, "reject", reason);
  }

  #decideSuggestion(suggestionId: string, action: SuggestionDecision, reason?: string): boolean {
    const room = this.room;
    if (!room?.isHost || !this.pendingSuggestions.some((entry) => entry.id === suggestionId)) return false;
    if (this.suggestionDecisions[suggestionId]) return false;
    const waits = room.serverFeatures?.includes("request_id") ?? false;
    const sent = action === "approve" ? room.approveSuggestion(suggestionId) : room.rejectSuggestion(suggestionId, reason);
    if (!sent) return false;
    if (waits) this.suggestionDecisions = { ...this.suggestionDecisions, [suggestionId]: action };
    else this.#finishSuggestion(suggestionId);
    this.#emit();
    return true;
  }

  #finishSuggestion(suggestionId: string) {
    this.pendingSuggestions = this.pendingSuggestions.filter((entry) => entry.id !== suggestionId);
    if (!(suggestionId in this.suggestionDecisions)) return;
    const decisions = { ...this.suggestionDecisions };
    delete decisions[suggestionId];
    this.suggestionDecisions = decisions;
  }

  #resendOutgoingSuggestions() {
    const room = this.room;
    if (!room?.roomCode || room.isHost || !room.serverFeatures?.includes("suggestion_ack")) return;
    for (const track of this.#outgoingSuggestions.values()) room.suggestTrack(track);
  }

  #clearSuggestions() {
    this.pendingSuggestions = [];
    this.submittedSuggestions = [];
    this.suggestionDecisions = {};
    this.#outgoingSuggestions.clear();
    this.#autoApprovingSuggestions.clear();
  }

  #stopRoom(leaveRoom = true) {
    const room = this.room;
    this.room = undefined;
    this.queue?.setReorderLocked(false);
    this.#unlockControls();
    this.joinRequests = [];
    this.#clearSuggestions();
    this.pendingCode = "";
    this.#kickedBlocked.clear();
    this.#roomTracks = [];
    this.#roomIndex = -1;
    this.#publishedQueue = [];
    this.#pendingQueueKeys = [];
    this.#lastRoomTrackId = undefined;
    this.#lastRoomTrackIndex = -1;
    this.#lastRoomQueueKey = "";
    this.#lastRoomPositionBucket = -1;
    this.#lastRoomPositionMs = -1;
    this.#lastRoomVolume = undefined;
    this.#hostSequence = 0;
    this.#roomLastUpdate = 0;
    this.#roomPlaybackRevision = 0;
    if (leaveRoom) room?.leaveRoom();
    else room?.close();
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
    return upcomingTracks(this.queue?.trackInfos() ?? [], this.#env.player()?.getVideoData()?.video_id, this.queue?.selectedIndex ?? -1);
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
      queue: this.#roomQueueTracks(),
      isPlaying: state === PLAYING,
      positionMs: Math.max(0, Math.round(player.getCurrentTime() * 1000)),
      settled: !!wanted && wanted.trackId === trackId && !this.#roomBarrier && readyForPlayback(state),
    };
  }

  /**
   * Host -> room: a new current track and its upcoming queue. The server treats
   * every change_track as a new timeline (position 0, paused), so this must not
   * be used to republish an unchanged track.
   */
  #publishRoomTrack(force = false) {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track) return;
    const index = this.queue?.selectedIndex ?? -1;
    if (!force && track.id === this.#lastRoomTrackId && index === this.#lastRoomTrackIndex) return;
    this.#enforceRoomPlaybackRate();
    const position = Math.max(0, Math.round((this.#env.player()?.getCurrentTime() ?? 0) * 1000));
    const queue = publishableQueue(this.#roomQueueTracks());
    this.#lastRoomTrackId = track.id;
    this.#lastRoomTrackIndex = index;
    this.#publishedQueue = queue;
    this.#lastRoomQueueKey = queue.map((entry) => entry.id).join("\n");
    this.#lastRoomPositionBucket = Math.floor(position / ROOM_POSITION_BUCKET_MS);
    this.#lastRoomPositionMs = position;
    // The server owns revisions; a client change_track sends the default 0.
    const queueTitle = this.queue?.sourceTitle;
    room.hostPublish({ ...playbackAction(track, position, 0, queue, room.serverTimeNow()), ...(queueTitle ? { queueTitle } : {}) });
    // change_track always resets the server to 0/paused; restore the real state
    // immediately instead of waiting for the next player event.
    this.#publishCurrentProgress();
  }

  #publishRoomQueue(force = false) {
    const room = this.room;
    if (!room?.isHost) return;
    this.#enforceRoomPlaybackRate();
    const queue = publishableQueue(this.#roomQueueTracks());
    const key = queue.map((entry) => entry.id).join("\n");
    if (!force && key === this.#lastRoomQueueKey) return;
    this.#lastRoomQueueKey = key;
    this.#publishedQueue = queue;
    this.#pendingQueueKeys.push(key);
    if (this.#pendingQueueKeys.length > 32) this.#pendingQueueKeys.shift();
    room.hostPublish(queueAction(queue, this.#lastRoomTrackId, this.queue?.sourceTitle));
  }

  /** A cleared queue ends the room's last track: pause guests before the empty sync. */
  #publishRoomStopped(): boolean {
    const queue = this.queue;
    if (!queue || queue.videoList.length > 0 || !this.#lastRoomTrackId) return false;
    const position = Math.max(0, Math.round((this.#env.player()?.getCurrentTime() ?? 0) * 1000));
    this.#publishPauseAt(this.#lastRoomTrackId, position);
    this.#lastRoomTrackId = undefined;
    this.#lastRoomTrackIndex = -1;
    return true;
  }

  /** Guests extrapolate at 1x, so the host plays at 1x too. */
  #enforceRoomPlaybackRate() {
    if (!this.room?.isHost) return;
    const player = this.#env.player();
    if (!player || typeof player.getPlaybackRate !== "function" || Math.abs(player.getPlaybackRate() - 1) <= 0.001) return;
    this.#allowPlayer += 1;
    try {
      player.setPlaybackRate(1);
    } finally {
      this.#allowPlayer -= 1;
    }
  }

  #nextHostSequence() {
    return ++this.#hostSequence;
  }

  /** Host promotion: announce the new host's instance, then restore its position at once. */
  #becomeRoomHost() {
    if (!this.room?.isHost) return;
    this.#lastRoomTrackId = undefined;
    this.#lastRoomTrackIndex = -1;
    this.#watchSeeks();
    this.#publishRoomTrack();
    this.#publishRoomQueue();
    this.#publishRoomVolume(undefined, true);
    this.applyBlocklist();
  }

  /** Host -> room: after a reconnect, resume without restarting the same track. */
  #onRoomReconnected(state: RoomState) {
    const room = this.room;
    if (!room?.isHost) return;
    this.#roomLastUpdate = Math.max(this.#roomLastUpdate, state.lastUpdate ?? 0);
    const track = this.#currentTrack();
    if (track && track.id === state.currentTrack?.id) {
      this.#lastRoomTrackId = track.id;
      this.#lastRoomTrackIndex = this.queue?.selectedIndex ?? -1;
      // Compare the local queue with the server's snapshot, so a host edit made
      // while disconnected is republished and an identical queue is not.
      this.#publishedQueue = publishableQueue(state.queue ?? []);
      this.#lastRoomQueueKey = this.#publishedQueue.map((entry) => entry.id).join("\n");
      this.#publishRoomQueue();
      this.#publishRoomVolume(undefined, true);
      this.#publishCurrentProgress();
      return;
    }
    if (!track && state.currentTrack) {
      this.#publishPauseAt(state.currentTrack.id, state.position);
      this.#lastRoomTrackId = undefined;
      this.#lastRoomTrackIndex = -1;
      this.#publishRoomQueue(true);
      return;
    }
    this.#lastRoomTrackId = undefined;
    this.#lastRoomTrackIndex = -1;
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
    const position = Math.max(0, Math.round(positionMs ?? 0));
    this.#lastRoomPositionMs = position;
    const capturedAt = room.serverTimeNow();
    room.hostPublish({
      action: "pause",
      trackId,
      position,
      hostSequence: this.#nextHostSequence(),
      ...(capturedAt !== undefined ? { capturedAtServerTime: capturedAt } : {}),
    });
  }

  /** Guest: the server measured our position against its timeline; nudge if still fresh. */
  #correctDrift(sample: { positionMs: number; capturedAtServerTime: number; driftMs: number }) {
    const wanted = this.#roomWanted;
    const player = this.#env.player();
    if (!wanted || !player || player.getVideoData()?.video_id !== wanted.trackId) return;
    if (this.room?.isHost || this.#roomBarrier || !wanted.playing) return;
    if (sample.capturedAtServerTime <= 0 || sample.capturedAtServerTime < this.#roomLastUpdate) return;
    const position = Math.max(0, sample.positionMs - sample.driftMs);
    this.#roomWanted = {
      ...wanted,
      position,
      playing: true,
      effectiveAt: sample.capturedAtServerTime,
    };
    // Metrolist anchors the corrected timeline at the ping's capture time, so
    // local corrections made while the pong was in flight are not applied twice.
    this.#syncRoomPosition(position, sample.capturedAtServerTime, true);
  }

  /** Host -> room: play/pause with the position, so late guests land in the right spot. */
  #publishRoomProgress(state: number, positionSeconds?: number) {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track || track.id !== this.#lastRoomTrackId) return;
    this.#enforceRoomPlaybackRate();
    const position =
      typeof positionSeconds === "number"
        ? Math.max(0, Math.round(positionSeconds * 1000))
        : Math.max(0, Math.round((this.#env.player()?.getCurrentTime() ?? 0) * 1000));
    this.#lastRoomPositionMs = position;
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

  /** Host -> room: a seek to the position the host or a guest asked for. */
  #publishRoomSeek(seconds: number) {
    const room = this.room;
    if (!room?.isHost) return;
    const track = this.#currentTrack();
    if (!track || track.id !== this.#lastRoomTrackId || !Number.isFinite(seconds)) return;
    const position = Math.max(0, Math.round(seconds * 1000));
    this.#lastRoomPositionMs = position;
    room.hostPublish({
      action: "seek",
      trackId: track.id,
      position,
      hostSequence: this.#nextHostSequence(),
    });
  }

  /** A paused seek moves the player without progress events, so publish only real moves. */
  #publishRoomSeekIfMoved(seconds: number) {
    const position = Math.max(0, Math.round(seconds * 1000));
    if (this.#lastRoomPositionMs >= 0 && Math.abs(position - this.#lastRoomPositionMs) < 50) return;
    this.#publishRoomSeek(seconds);
  }

  #olderRoomUpdate(revision = 0, timestamp?: number) {
    return (
      revision > 0 &&
      (revision < this.#roomPlaybackRevision ||
        (revision === this.#roomPlaybackRevision && timestamp !== undefined && timestamp < this.#roomLastUpdate))
    );
  }

  #applyUpcoming(action: PlaybackActionPayload) {
    const queue = this.queue;
    if (!queue) return;
    if (!this.room?.isHost) {
      const start = this.#roomIndex + 1;
      const upcoming = upcomingAfter(this.#roomTracks.slice(start), action);
      this.#roomTracks = [...this.#roomTracks.slice(0, start), ...upcoming];
      queue.setRoomQueue(roomQueue(this.#roomTracks), this.#roomIndex);
      return;
    }
    const canonical = upcomingAfter(this.#publishedQueue, action);
    const key = canonical.map((track) => track.id).join("\n");
    if (action.action === "sync_queue" && !action.originUserId) {
      const echo = this.#pendingQueueKeys.indexOf(key);
      if (echo >= 0) {
        this.#pendingQueueKeys.splice(0, echo + 1);
        return;
      }
    }
    if (action.originUserId && action.originUserId === this.room.userId) return;
    const local = queue.videoList;
    const id = this.#env.player()?.getVideoData()?.video_id;
    const index = id && local[queue.selectedIndex]?.videoId === id ? queue.selectedIndex : local.findIndex((video) => video.videoId === id);
    const upcoming = reconcileHostQueue(this.#publishedQueue, local.slice(index + 1), canonical);
    this.#publishedQueue = canonical;
    this.#lastRoomQueueKey = key;
    const videoList = [...local.slice(0, index + 1), ...upcoming];
    if (!queue.reorderVideoList(videoList)) {
      queue.setVideoList(videoList);
      if (index >= 0) queue.setIndex(index);
    }
    if (this.connection?.mode === "host") void this.connection.broadcast("SYNC_QUEUE", { videoList });
  }

  /** The host's publication, applied to this guest's queue and player. */
  #onRoomPlayback(action: PlaybackActionPayload) {
    if (this.#olderRoomUpdate(action.revision, action.serverTime)) return;
    if (action.revision && action.revision > 0) this.#roomPlaybackRevision = action.revision;
    if (["sync_queue", "queue_add", "queue_remove", "queue_clear"].includes(action.action)) {
      this.#applyUpcoming(action);
      return;
    }
    if (this.room?.isHost) return;
    const queue = this.queue;
    switch (action.action) {
      case "change_track": {
        if (!queue) return;
        const track = action.trackInfo ?? (action.trackId ? this.#roomTracks.find((entry) => entry.id === action.trackId) : undefined);
        if (!track) return;
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        // The server resets every change_track to position 0 and paused, and
        // sends the upcoming queue (which may be empty) when it replaces it.
        const canonical = action.replaceQueue === true || (action.revision ?? 0) > 0;
        if (canonical) this.#roomTracks = [track, ...(action.queue ?? [])];
        else if (this.#roomTracks.some((entry) => entry.id === track.id)) {
          this.#roomTracks = this.#roomTracks.map((entry) => (entry.id === track.id ? track : entry));
        } else {
          this.#roomTracks = [...this.#roomTracks, track];
        }
        this.#rememberRoomPlayback(track.id, action.position ?? 0, false, action.serverTime);
        this.#startRoomBarrier(track.id, action.revision ?? 0);
        this.#roomIndex = this.#roomTracks.findIndex((entry) => entry.id === track.id);
        queue.setRoomQueue(roomQueue(this.#roomTracks), this.#roomIndex);
        this.#applyRoomWanted();
        this.#bufferReadyIfLoaded();
        return;
      }
      case "play":
      case "pause":
      case "seek":
        if (action.trackId && this.#roomBarrier && action.trackId !== this.#roomBarrier.trackId) return;
        this.#roomLastUpdate = Math.max(this.#roomLastUpdate, action.serverTime ?? 0);
        this.#rememberRoomPlayback(
          action.trackId,
          action.position,
          action.action === "seek" ? undefined : action.action === "play",
          action.serverTime,
        );
        if (!this.#roomBarrier) this.#applyRoomWanted();
        return;
      case "skip_next":
      case "skip_prev": {
        const player = this.#env.player();
        const wanted = this.#roomWanted;
        if (!player || !wanted || player.getVideoData()?.video_id !== wanted.trackId) return;
        this.#clearRoomBarrier();
        this.#cancelDrift();
        const next = action.action === "skip_next";
        const index = this.#roomIndex + (next ? 1 : -1);
        const track = this.#roomTracks[index];
        if (track) {
          this.#roomIndex = index;
          this.#rememberRoomPlayback(track.id, 0, wanted.playing, action.serverTime);
        } else this.room?.requestSync();
        this.#allowPlayer++;
        try {
          if (next) player.nextVideo();
          else player.previousVideo();
        } finally {
          this.#allowPlayer--;
        }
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
    this.#applyRoomVolume(state.volume);
    const tracks = [...(state.currentTrack ? [state.currentTrack] : []), ...(state.queue ?? [])];
    this.#roomTracks = tracks;
    this.#roomIndex = state.currentTrack ? 0 : -1;
    const barrier = this.#roomBarrier;
    if (!state.currentTrack || (barrier && barrier.trackId !== state.currentTrack.id)) this.#clearRoomBarrier();
    if (state.currentTrack) this.#rememberRoomPlayback(state.currentTrack.id, state.position, state.isPlaying, state.lastUpdate);
    else this.#roomWanted = undefined;
    this.queue?.setRoomQueue(roomQueue(tracks), this.#roomIndex);
    if (state.currentTrack) {
      if (!this.#roomBarrier) this.#applyRoomWanted();
    } else {
      this.#cancelDrift();
      this.#pauseRoomGuest();
    }
  }

  /** Only change_track opens a barrier. Metadata alone does not imply readiness. */
  #bufferReadyIfLoaded() {
    const room = this.room;
    const barrier = this.#roomBarrier;
    const player = this.#env.player();
    if (!room || room.isHost || !barrier || barrier.ready || player?.getVideoData()?.video_id !== barrier.trackId) return;
    if (!readyForPlayback(player.getPlayerState())) return;
    barrier.ready = true;
    room.bufferReady(barrier.trackId, barrier.revision);
    this.#startRoomBarrierTimeout(barrier.trackId);
  }

  /** Starts a change_track barrier: hold the paused target until buffer_complete. */
  #startRoomBarrier(trackId: string, revision: number) {
    this.#endedTrack = undefined;
    this.#clearRoomBarrier();
    this.#cancelDrift();
    this.#roomBarrier = { trackId, revision, ready: false };
    this.#startRoomBarrierTimeout(trackId);
  }

  #clearRoomBarrier() {
    if (this.#roomBarrierTimer !== undefined) clearTimeout(this.#roomBarrierTimer);
    this.#roomBarrierTimer = undefined;
    this.#roomBarrier = undefined;
  }

  #startRoomBarrierTimeout(trackId: string) {
    if (this.#roomBarrierTimer !== undefined) clearTimeout(this.#roomBarrierTimer);
    this.#roomBarrierTimer = setTimeout(() => {
      this.#roomBarrierTimer = undefined;
      const barrier = this.#roomBarrier;
      if (!barrier || barrier.trackId !== trackId) return;
      this.#roomBarrier = undefined;
      this.room?.requestSync();
    }, ROOM_BARRIER_TIMEOUT_MS);
  }

  /** buffer_complete: release the barrier and apply its latest timeline. */
  #completeRoomBarrier(trackId: string) {
    const barrier = this.#roomBarrier;
    if (!barrier || barrier.trackId !== trackId || !barrier.ready) return;
    this.#clearRoomBarrier();
    this.#applyRoomWanted();
  }

  #applyRoomSync(state: SyncStatePayload) {
    // A snapshot older than an action already applied describes a stale timeline.
    const revision = state.revision ?? 0;
    if (this.#olderRoomUpdate(revision, state.lastUpdate)) return;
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

  /** Extrapolates a room position to now, as Metrolist's positionAt does. */
  #roomTargetMs(position: number, effectiveAt: number | undefined, playing: boolean) {
    const now = this.room?.serverTimeNow();
    const elapsed = playing && effectiveAt !== undefined && now !== undefined ? Math.max(0, now - effectiveAt) : 0;
    return Math.max(0, position + elapsed);
  }

  /** Moves the player to a room position and play state through the lock. */
  #applyPlayerTimeline(positionMs: number, playing: boolean, forceSeek: boolean) {
    const player = this.#env.player();
    if (!player) return;
    const duration = player.getDuration();
    const seconds = Math.max(0, duration > 0 ? Math.min(positionMs, duration * 1000) : positionMs) / 1000;
    this.#allowPlayer += 1;
    this.#gate.hold();
    try {
      if (Math.abs(seconds - player.getCurrentTime()) >= (forceSeek ? DRIFT_NONE_MS / 1000 : SEEK_TOLERANCE_S)) player.seekTo(seconds);
      if (playing) {
        if (player.getPlayerState() !== PLAYING) player.playVideo();
      } else if (player.getPlayerState() !== PAUSED) {
        player.pauseVideo();
      }
    } finally {
      this.#gate.release();
      this.#allowPlayer -= 1;
    }
  }

  /** Applies a room timeline using Metrolist's drift policy: seek, nudge speed, or leave alone. */
  #syncRoomPosition(position: number, effectiveAt: number | undefined, playing: boolean) {
    const player = this.#env.player();
    const wanted = this.#roomWanted;
    if (!player || !wanted) return;
    if ((player.getVideoData()?.video_id ?? "") !== wanted.trackId) return;
    const now = this.room?.serverTimeNow();
    const target = this.#roomTargetMs(position, effectiveAt, playing);
    const currentMs = Math.max(0, Math.round(player.getCurrentTime() * 1000));
    const correction = driftCorrection(currentMs, target, playing, effectiveAt !== undefined && now !== undefined);
    if (correction.kind === "seek") {
      this.#cancelDrift();
      this.#applyPlayerTimeline(correction.positionMs, playing, true);
    } else if (correction.kind === "soft") {
      this.#applyPlayerTimeline(target, playing, false);
      this.#startDrift(position, effectiveAt!, correction.speed, correction.durationMs);
    } else {
      this.#cancelDrift();
      this.#applyPlayerTimeline(target, playing, false);
    }
  }

  #startDrift(anchor: number, effectiveAt: number, speed: number, durationMs: number) {
    if (!this.#env.player()) return;
    const generation = ++this.#driftGeneration;
    if (this.#driftTimer !== undefined) clearTimeout(this.#driftTimer);
    this.#setRoomPlaybackRate(speed);
    const deadline = performance.now() + durationMs;
    const tick = () => {
      this.#driftTimer = undefined;
      if (generation !== this.#driftGeneration) return;
      const player = this.#env.player();
      if (!player) return;
      const drift = this.#roomTargetMs(anchor, effectiveAt, true) - player.getCurrentTime() * 1000;
      if (Math.abs(drift) < DRIFT_NONE_MS || drift > 0 !== speed > 1 || performance.now() >= deadline) {
        this.#setRoomPlaybackRate(1);
        return;
      }
      this.#driftTimer = setTimeout(tick, DRIFT_TICK_MS);
    };
    this.#driftTimer = setTimeout(tick, DRIFT_TICK_MS);
  }

  #cancelDrift() {
    if (this.#driftTimer === undefined) return;
    clearTimeout(this.#driftTimer);
    this.#driftTimer = undefined;
    this.#driftGeneration += 1;
    this.#setRoomPlaybackRate(1);
  }

  #setRoomPlaybackRate(rate: number) {
    const player = this.#env.player();
    if (!player) return;
    this.#allowPlayer += 1;
    try {
      player.setPlaybackRate(rate);
    } finally {
      this.#allowPlayer -= 1;
    }
  }

  /** Applies the remembered timeline once the host's track is the one loaded. */
  #applyRoomWanted() {
    const player = this.#env.player();
    const wanted = this.#roomWanted;
    if (!player || !wanted) return;
    if ((player.getVideoData()?.video_id ?? "") !== wanted.trackId) return;
    const barrier = this.#roomBarrier?.trackId === wanted.trackId ? this.#roomBarrier : undefined;
    if (barrier) {
      // Hold the barrier's paused target until the server sends buffer_complete.
      if (!readyForPlayback(player.getPlayerState())) return;
      if (!barrier.ready) this.#applyPlayerTimeline(this.#roomTargetMs(wanted.position, wanted.effectiveAt, wanted.playing), false, true);
      else if (player.getPlayerState() === PLAYING) this.#pauseRoomGuest();
      return;
    }
    if (wanted.playing) {
      // The end-of-track sync can still describe the exhausted timeline.
      // Playing it again immediately fires another ended event.
      const ended = this.#endedTrack;
      if (ended?.id === wanted.trackId && ended.durationMs > 0) {
        if (this.#roomTargetMs(wanted.position, wanted.effectiveAt, true) >= ended.durationMs - DRIFT_SEEK_MS) return;
      }
      this.#endedTrack = undefined;
      this.#syncRoomPosition(wanted.position, wanted.effectiveAt, true);
      return;
    }
    this.#cancelDrift();
    this.#applyPlayerTimeline(wanted.position, false, true);
  }

  /**
   * Guest: follow the host's volume when the setting is on. A local mute/zero
   * volume wins, as Metrolist's applyHostVolume does.
   */
  #applyRoomVolume(volume: number | undefined) {
    if (!this.#env.syncHostVolume() || this.room?.isHost) return;
    if (typeof volume !== "number" || !Number.isFinite(volume)) return;
    const player = this.#env.player();
    if (!player || player.getVolume() <= 1 || player.isMuted?.() === true) return;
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
      if (this.#endedTrack && this.#endedTrack.id === this.#roomWanted?.trackId) return;
      this.#applyRoomWanted();
      this.#bufferReadyIfLoaded();
    };
    player.addEventListener("videodatachange", onVideoData);
    // At the end of a track the guest must not replay it locally while the host
    // moves on. Ask for the room state once, then let the host's change_track load.
    const onState = () => {
      if (this.room?.isHost) return;
      if (this.#roomBarrier && !this.#allowPlayer) {
        this.#applyRoomWanted();
        this.#bufferReadyIfLoaded();
        return;
      }
      const state = player.getPlayerState();
      const id = this.#roomWanted?.trackId;
      if (state === 0 && id && id !== this.#endedTrack?.id && player.getVideoData()?.video_id === id) {
        this.#endedTrack = { id, durationMs: player.getDuration() * 1000 };
        this.room?.requestSync();
      } else if (state === PLAYING) {
        this.#endedTrack = undefined;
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
            const sameState =
              (name === "playVideo" && wanted?.playing && !this.#roomBarrier) || (name === "pauseVideo" && wanted && !wanted.playing);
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
    this.#endedTrack = undefined;
    this.#roomWanted = undefined;
    this.#clearRoomBarrier();
    this.#cancelDrift();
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

  /** A guest with full control seeking with YTM's progress bar tells the host; a room host tells the room. */
  #watchSeeks() {
    if (this.#seekWatch) return;
    const progresses = Array.from(
      document.querySelectorAll<HTMLElement & { _update?: (...args: unknown[]) => void }>("tp-yt-paper-progress"),
    ).filter((el) => {
      // YTM's volume slider contains its own paper-progress track, so a volume
      // drag would be broadcast as a time position and seek the host: only the
      // seek bar may report a seek.
      const slider = el.closest("tp-yt-paper-slider");
      return !slider || slider.id === "progress-bar";
    });
    const restores: (() => void)[] = [];
    for (const progress of progresses) {
      const original = progress._update;
      if (!original) continue;
      progress._update = (...args: unknown[]) => {
        const now = args[0];
        const player = this.#env.player();
        const seeked = typeof now === "number" && !!player && Math.abs(now - player.getCurrentTime()) > SEEK_TOLERANCE_S;
        if (typeof now === "number" && seeked) {
          if (this.room?.isHost) this.#publishRoomSeekIfMoved(now);
          else if (this.connection?.mode === "guest" && this.permission === "all") {
            void this.connection.broadcast("SYNC_PROGRESS", { progress: now, state: player?.getPlayerState() });
          }
        }
        original.call(progress, ...args);
      };
      restores.push(() => (progress._update = original));
    }
    if (!restores.length) return;
    this.#seekWatch = () => {
      this.#seekWatch = undefined;
      for (const restore of restores.splice(0)) restore();
    };
    this.#rollback.push(this.#seekWatch);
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
    // Paused playback reports progress too when the host seeks: publish a seek.
    const onProgress = (seconds: number) => {
      if (this.#gate.active) return;
      if (this.connection?.mode !== "host" && !this.room?.isHost) return;
      const state = player.getPlayerState();
      if (state !== PLAYING) {
        if (state === PAUSED && this.room?.isHost) {
          this.#enforceRoomPlaybackRate();
          this.#publishRoomSeekIfMoved(seconds);
        }
        return;
      }
      this.#enforceRoomPlaybackRate();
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
        this.#publishRoomTrack(name === "dataloaded");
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
    const onRate = () => this.#enforceRoomPlaybackRate();
    player.addEventListener("onPlaybackRateChange", onRate);
    if (this.room?.isHost) this.#watchSeeks();
    this.#rollback.push(() => {
      player.removeEventListener("onStateChange", onState);
      player.removeEventListener("onVideoProgress", onProgress);
      player.removeEventListener("videodatachange", onVideoData);
      player.removeEventListener("onVolumeChange", onVolume);
      player.removeEventListener("onPlaybackRateChange", onRate);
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

  /** Explicitly leaves the session and forgets any remembered room token. */
  stop() {
    this.#stop(true, true);
  }

  /** Stops locally without leaving the room, so an opted-in session can resume after a restart. */
  detach() {
    const currentServer = this.#env.roomServerUrl?.();
    const saved = this.#rememberedSession;
    const clear = !this.#rememberRoomSession() || (!!saved && currentServer !== undefined && saved.serverUrl !== currentServer);
    // A transient restore failure leaves no live session, but its saved
    // token should survive shutdown for the next launch.
    this.#stop(clear || !saved, clear);
  }

  #stop(leaveRoom: boolean, clearSession: boolean) {
    this.#attempt++;
    this.connecting = false;
    this.#promotionToken += 1;
    this.#promotionRunning = false;
    this.#hostAttached = undefined;
    this.#hostListener = undefined;
    this.#stopRoom(leaveRoom);
    if (clearSession) this.#clearRoomSession();
    else this.#rememberedSession = undefined;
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

  #fail(message: string, leaveRoom = true, clearSession = true) {
    this.#env.toast(message);
    this.#stop(leaveRoom, clearSession);
    return false;
  }
}

/** Metrolist's drift correction policy for a guest following a room timeline. */
function driftCorrection(
  currentPositionMs: number,
  targetPositionMs: number,
  playing: boolean,
  clockSynchronized: boolean,
): { kind: "none" } | { kind: "seek"; positionMs: number } | { kind: "soft"; speed: number; durationMs: number } {
  const drift = targetPositionMs - currentPositionMs;
  if (Math.abs(drift) < DRIFT_NONE_MS) return { kind: "none" };
  if (!playing || !clockSynchronized || Math.abs(drift) > DRIFT_SEEK_MS) return { kind: "seek", positionMs: targetPositionMs };
  const speedDelta = Math.max(-DRIFT_MAX_SPEED_DELTA, Math.min(DRIFT_MAX_SPEED_DELTA, drift / 20_000));
  const durationMs = Math.min(DRIFT_MAX_DURATION_MS, Math.abs(drift) / Math.max(Math.abs(speedDelta), 0.001));
  return { kind: "soft", speed: 1 + speedDelta, durationMs };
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
