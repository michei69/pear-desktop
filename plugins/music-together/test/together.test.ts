import type { DataConnection } from "peerjs";
import type { YTPlayerApi } from "@pear/sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ConnectionLike, ConnectionListener, ConnectionMode } from "../connection.ts";
import { accountFromMenu } from "../account.ts";
import { Queue } from "../queue.ts";
import type { PlaybackActionPayload, RoomState, TrackInfo, UserInfo } from "../listen-together/protocol.ts";
import type { ConnectionState, GuestPlaybackSnapshot, RoomEvents } from "../listen-together/room.ts";
import type { PersistedRoomSession, RoomSessionStore } from "../listen-together/session-store.ts";
import { Together, type RoomLike, type TogetherEnvironment } from "../together.ts";
import type { ConnectionEventMap, ConnectionEventUnion, Permission } from "../types.ts";
import { fakeQueue } from "./queue-fake.ts";

// An in-memory PeerJS: the host sees each guest's connection, guests see the host.
class Network {
  host: FakeConnection | undefined;
  guests: FakeConnection[] = [];
}

class FakeConnection implements ConnectionLike {
  mode: ConnectionMode = "disconnected";
  listeners: ConnectionListener[] = [];
  connectionListeners: ((connection?: DataConnection) => void)[] = [];
  constructor(
    public id: string,
    protected network: Network,
  ) {}
  waitForReady() {
    // An open signalling socket is not a session: markHost claims the role.
    this.network.host ??= this;
    return Promise.resolve(this.id);
  }
  markHost() {
    if (this.mode === "disconnected") this.mode = "host";
  }
  async connect() {
    this.mode = "guest";
    if (this.network.host === this) this.network.host = undefined;
    this.network.guests.push(this);
  }
  disconnect() {
    this.mode = "disconnected";
    if (this.network.host === this) this.network.host = undefined;
  }
  async broadcast<Event extends keyof ConnectionEventMap>(type: Event, payload: ConnectionEventMap[Event], after?: ConnectionEventUnion[]) {
    this.sendRaw(structuredClone({ type, payload, ...(after ? { after } : {}) }));
  }
  on(listener: ConnectionListener) {
    this.listeners.push(listener);
  }
  onConnections(listener: (connection?: DataConnection) => void) {
    this.connectionListeners.push(listener);
  }
  /** Delivers an event to the other side, malformed or not, as PeerJS would. */
  sendRaw(event: unknown) {
    const targets = this.mode === "host" ? this.network.guests : this.network.host ? [this.network.host] : [];
    for (const target of targets) {
      const conn = this.mode === "host" ? null : ({ peer: this.id, open: true } as never);
      for (const listener of target.listeners) listener(structuredClone(event) as ConnectionEventUnion, conn);
    }
  }
  /** What PeerJS reports when one guest's data connection closes. */
  peerCloses(peer: string) {
    for (const listener of this.connectionListeners) listener({ peer, open: false } as DataConnection);
  }
}

/** YTM's player API, reduced to what the session drives. */
class FakePlayer {
  state = 1;
  time = 0;
  listeners = new Map<string, ((...args: unknown[]) => void)[]>();

  addEventListener(type: string, listener: (...args: unknown[]) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (...args: unknown[]) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((it) => it !== listener),
    );
  }
  emit(type: string, ...args: unknown[]) {
    for (const listener of this.listeners.get(type) ?? []) listener(...args);
  }
  getPlayerState() {
    return this.state;
  }
  getCurrentTime() {
    return this.time;
  }
  seekTo(seconds: number) {
    this.time = seconds;
  }
  playVideo() {
    this.state = 1;
  }
  pauseVideo() {
    this.state = 2;
  }
  volume = 50;
  muted = false;
  duration = 200;
  loaded: string[] = [];
  nextCalls = 0;
  previousCalls = 0;
  stopCalls = 0;
  rate = 1;
  shuffled = false;
  video = { video_id: "a", title: "Track A", author: "Artist A" };
  loadVideoById(spec: string | { videoId?: string; video_id?: string }) {
    const id = typeof spec === "string" ? spec : (spec.videoId ?? spec.video_id);
    if (id) this.loaded.push(id);
  }
  cueVideoById(spec: string | { videoId?: string; video_id?: string }) {
    this.loadVideoById(spec);
  }
  loadVideoByPlayerVars(vars: { video_id?: string; videoId?: string }) {
    const id = vars.video_id ?? vars.videoId;
    if (id) this.loaded.push(id);
  }
  nextVideo() {
    this.nextCalls += 1;
  }
  previousVideo() {
    this.previousCalls += 1;
  }
  stopVideo() {
    this.stopCalls += 1;
  }
  setPlaybackRate(rate: number) {
    this.rate = rate;
  }
  getPlaybackRate() {
    return this.rate;
  }
  setShuffle() {
    this.shuffled = true;
  }
  getVideoData() {
    return this.video;
  }
  getPlayerResponse() {
    return {
      videoDetails: {
        videoId: this.video.video_id,
        title: this.video.title,
        author: this.video.author,
        lengthSeconds: String(this.duration),
        thumbnail: { thumbnails: [{ url: "https://i.example/cover.jpg", width: 120, height: 120 }] },
      },
    } as never;
  }
  getDuration() {
    return this.duration;
  }
  getVolume() {
    return this.volume;
  }
  setVolume(volume: number) {
    this.volume = volume;
  }
  isMuted() {
    return this.muted;
  }
  mute() {
    this.muted = true;
  }
  unMute() {
    this.muted = false;
  }
  asApi() {
    return this as unknown as YTPlayerApi;
  }
}

/** A metroserver room driven by the test instead of a socket. */
class FakeRoom implements RoomLike {
  state: ConnectionState = "disconnected";
  roomCode: string | undefined;
  userId: string | undefined;
  isHost = false;
  users: UserInfo[] = [];
  events: Partial<RoomEvents> = {};
  published: PlaybackActionPayload[] = [];
  guestPlayback: (() => GuestPlaybackSnapshot | undefined) | undefined;
  approved: string[] = [];
  rejected: string[] = [];
  rejectedReasons: (string | undefined)[] = [];
  kicked: string[] = [];
  kickedReasons: (string | undefined)[] = [];
  suggested: TrackInfo[] = [];
  approvedSuggestions: string[] = [];
  rejectedSuggestions: string[] = [];
  rejectedSuggestionReasons: (string | undefined)[] = [];
  serverFeatures: string[] = [];
  buffered: { trackId: string; trackRevision?: number }[] = [];
  requests = 0;
  left = false;
  closed = false;
  serverUrl = "wss://test.invalid/ws";
  joinState: RoomState | undefined;
  resumeState: RoomState | undefined;
  resumeIsHost: boolean | undefined;
  resumeFailure: Error | undefined;
  resumedWith: { sessionToken: string; roomCode: string | undefined } | undefined;

  async connect() {
    this.state = "connected";
  }

  async createRoom(username: string) {
    this.isHost = true;
    this.roomCode = "ROOM1234";
    this.userId = "room-host";
    this.users = [{ userId: this.userId, username, isHost: true, isConnected: true }];
    this.events.members?.(this.users);
    this.events.session?.({
      serverUrl: this.serverUrl,
      roomCode: this.roomCode,
      userId: this.userId,
      sessionToken: "token",
      isHost: true,
    });
    return { roomCode: this.roomCode, userId: this.userId, sessionToken: "token" };
  }

  async joinRoom(code: string, username: string) {
    this.roomCode = code;
    this.isHost = false;
    this.userId = "room-guest";
    this.users = [
      { userId: "room-host", username: "Host", isHost: true, isConnected: true },
      { userId: this.userId, username, isHost: false, isConnected: true },
    ];
    const state = this.joinState ?? {
      roomCode: code,
      hostId: "room-host",
      users: this.users,
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 0,
    };
    this.users = state.users;
    this.events.session?.({
      serverUrl: this.serverUrl,
      roomCode: code,
      userId: this.userId,
      sessionToken: "token",
      isHost: false,
    });
    this.events.room?.(state);
    this.events.members?.(this.users);
    return state;
  }

  async resume(sessionToken: string, roomCode?: string) {
    this.resumedWith = { sessionToken, roomCode };
    if (this.resumeFailure) throw this.resumeFailure;
    this.roomCode = roomCode ?? "ROOM1234";
    this.isHost = this.resumeIsHost ?? false;
    this.userId = this.isHost ? "room-host" : "room-guest";
    const state = this.resumeState ?? {
      roomCode: this.roomCode,
      hostId: this.isHost ? this.userId : "room-host",
      users: this.isHost
        ? [{ userId: this.userId, username: "host-id", isHost: true, isConnected: true }]
        : [
            { userId: "room-host", username: "Host", isHost: true, isConnected: true },
            { userId: this.userId, username: "guest-id", isHost: false, isConnected: true },
          ],
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    this.users = state.users;
    this.state = "connected";
    this.events.room?.(state);
    this.events.members?.(this.users);
    return state;
  }

  approveJoin(userId: string) {
    this.approved.push(userId);
  }

  rejectJoin(userId: string, reason?: string) {
    this.rejected.push(userId);
    this.rejectedReasons.push(reason);
  }

  kickUser(userId: string, reason?: string) {
    this.kicked.push(userId);
    this.kickedReasons.push(reason);
  }

  suggestTrack(trackInfo: TrackInfo) {
    this.suggested.push(trackInfo);
    return true;
  }

  approveSuggestion(suggestionId: string) {
    this.approvedSuggestions.push(suggestionId);
    return true;
  }

  rejectSuggestion(suggestionId: string, reason?: string) {
    this.rejectedSuggestions.push(suggestionId);
    this.rejectedSuggestionReasons.push(reason);
    return true;
  }

  hostPublish(action: PlaybackActionPayload) {
    this.published.push(action);
  }

  requestSync() {
    this.requests += 1;
  }

  bufferReady(trackId: string, trackRevision?: number) {
    this.buffered.push({ trackId, ...(trackRevision !== undefined ? { trackRevision } : {}) });
  }

  now: number | undefined;
  serverTimeNow() {
    return this.now;
  }

  leaveRoom() {
    this.left = true;
    this.state = "disconnected";
  }

  close() {
    this.closed = true;
    this.state = "disconnected";
  }

  emit<K extends keyof RoomEvents>(kind: K, ...args: Parameters<RoomEvents[K]>) {
    (this.events[kind] as ((...values: Parameters<RoomEvents[K]>) => void) | undefined)?.(...args);
  }
}

/** A `tp-yt-paper-progress` element and the slider it belongs to. */
const progressBar = (sliderId: string) => ({
  _update: (_value?: number) => {},
  closest: (selector: string) => (selector === "tp-yt-paper-slider" ? { id: sliderId } : null),
});

beforeEach(() => {
  // YTM's /music/get_queue answers with queue items for the ids.
  const app = {
    networkManager: {
      fetch: async (_: string, body: { videoIds: string[] }) => ({
        queueDatas: body.videoIds.map((videoId) => ({ content: { playlistPanelVideoRenderer: { videoId } } })),
      }),
    },
  };
  vi.stubGlobal("document", {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => app,
    querySelectorAll: () => [],
  });
  vi.stubGlobal("requestAnimationFrame", (callback: (time: number) => void) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
});
afterEach(async () => {
  // Let the queue work the tests queued drain while the page stubs still exist.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  vi.unstubAllGlobals();
});

/** A room whose join stays pending until the test approves it. */
class PendingRoom extends FakeRoom {
  #approve: (() => void) | undefined;

  override joinRoom(code: string, username: string) {
    return new Promise<RoomState>((resolve) => {
      this.#approve = () => void super.joinRoom(code, username).then(resolve);
    });
  }

  approve() {
    this.#approve?.();
  }
}

function environment(
  network: Network,
  id: string,
  queue: ReturnType<typeof fakeQueue>,
  toasts: string[],
  options: {
    player?: FakePlayer;
    permission?: Permission;
    room?: FakeRoom;
    syncHostVolume?: boolean;
    autoApproveJoins?: boolean;
    autoApproveSuggestions?: boolean;
    blockedUsers?: string[];
    roomSession?: RoomSessionStore;
    roomServerUrl?: string;
    rememberRoomSession?: boolean;
  } = {},
): TogetherEnvironment {
  return {
    createConnection: () => new FakeConnection(id, network),
    ...(options.room
      ? {
          createRoom: (events, guestPlayback) => {
            options.room!.events = events;
            options.room!.guestPlayback = guestPlayback;
            return options.room!;
          },
        }
      : {}),
    queueElement: () => queue.element,
    player: () => options.player?.asApi() ?? null,
    toast: (message) => toasts.push(message),
    t: (_key, fallback = "", vars) => fallback.replace(/{{(\w+)}}/g, (_, name: string) => String(vars?.[name] ?? "")),
    account: () => null,
    name: () => id,
    defaultPermission: () => options.permission ?? "playlist",
    syncHostVolume: () => options.syncHostVolume ?? true,
    autoApproveJoins: () => options.autoApproveJoins ?? false,
    autoApproveSuggestions: () => options.autoApproveSuggestions ?? false,
    blockedUsers: () => options.blockedUsers ?? [],
    ...(options.roomSession ? { roomSession: options.roomSession } : {}),
    roomServerUrl: () => options.roomServerUrl ?? "wss://test.invalid/ws",
    ...(options.rememberRoomSession !== undefined ? { rememberRoomSession: () => options.rememberRoomSession! } : {}),
    setVolume: (volume) => options.player?.setVolume(volume),
    log: { warn() {}, error() {} },
  };
}

const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Lets the session's messages, the queue-sync debounce and the syncs that follow land. */
const settle = async () => {
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 130));
  await flush(8);
};

/** Waits out the ignore gate, which opens one frame after a remote edit landed. */
const releaseGate = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("the user's profile", () => {
  // The header of YTM's /account/account_menu answer.
  const menu = (header: unknown) => ({
    actions: [{ openPopupAction: { popup: { multiPageMenuRenderer: { header: { activeAccountHeaderRenderer: header } } } } }],
  });

  test("is the signed-in account's name, handle and photo", () => {
    const header = {
      accountName: { runs: [{ text: "Ada Lovelace" }] },
      channelHandle: { runs: [{ text: "@ada" }] },
      accountPhoto: { thumbnails: [{ url: "https://lh3.example/ada=s48", width: 48, height: 48 }] },
    };
    expect(accountFromMenu(menu(header))).toEqual({ handleId: "@ada", name: "Ada Lovelace", thumbnail: "https://lh3.example/ada=s48" });
    // No channel: the name stands in for the handle.
    expect(accountFromMenu(menu({ accountName: { runs: [{ text: "Ada" }] } }))).toEqual({ handleId: "Ada", name: "Ada", thumbnail: "" });
    expect(accountFromMenu({ actions: [] })).toBeNull();
    expect(accountFromMenu(undefined)).toBeNull();
  });

  test("falls back to the name setting when signed out", async () => {
    const network = new Network();
    const signedIn = new Together({
      ...environment(network, "host-id", fakeQueue(), []),
      account: () => ({ handleId: "@ada", name: "Ada", thumbnail: "photo" }),
    });
    expect(await signedIn.host()).toBe(true);
    expect(signedIn.profiles["host-id"]).toEqual({ id: "host-id", handleId: "@ada", name: "Ada", thumbnail: "photo" });

    const guest = new Together(environment(network, "guest-id", fakeQueue(), []));
    expect(await guest.join("host-id")).toBe(true);
    expect(guest.profiles["guest-id"]).toMatchObject({ id: "guest-id", name: "guest-id" });
    expect(guest.profiles["guest-id"]?.thumbnail).toContain("ui-avatars.com");
  });
});

describe("pear-desktop's Music Together", () => {
  test("YTM's own queue changes go to the session instead of the queue", () => {
    const queue = fakeQueue(["a"]);
    const shared = new Queue({ queue: queue.element, getProfile: () => undefined, t: (_k, f = "") => f });
    const events: ConnectionEventUnion[] = [];
    shared.on((event) => events.push(event));
    shared.setOwner({ id: "me", handleId: "", name: "Me", thumbnail: "" });
    shared.injection();
    queue.userAdds("b");
    expect(events).toEqual([{ type: "ADD_SONGS", payload: { videoList: [{ videoId: "b", ownerId: "me" }] } }]);
    expect(queue.ids()).toEqual(["a"]);
    // Autoplay is off during a session.
    queue.store.dispatch({ type: "ADD_AUTOMIX_ITEMS", payload: {} });
    shared.rollbackInjection();
    queue.userAdds("c");
    expect(queue.ids()).toEqual(["a", "c"]);
  });

  test("a guest's song reaches the host's queue and every guest's, with its owner", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a"]);
    const guestQueue = fakeQueue();
    const toasts: string[] = [];
    const host = new Together(environment(network, "host-id", hostQueue, toasts));
    const guest = new Together(environment(network, "guest-id", guestQueue, []));
    expect(await host.host()).toBe(true);
    expect(await guest.join("host-id")).toBe(true);
    await settle();
    // The guest got the host's queue and identified itself.
    expect(guestQueue.ids()).toEqual(["a"]);
    expect(toasts).toContain("guest-id joined Music Together");
    expect(Object.keys(guest.profiles).sort()).toEqual(["guest-id", "host-id"]);

    guestQueue.userAdds("b");
    await settle();
    expect(hostQueue.ids()).toEqual(["a", "b"]);
    expect(host.queue!.videoList.at(-1)).toEqual({ videoId: "b", ownerId: "guest-id" });
    expect(guestQueue.ids()).toEqual(["a", "b"]);
    host.stop();
    guest.stop();
  });

  test("an album added from a menu is mirrored and broadcast for every row", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a", "b"]);
    const guestQueue = fakeQueue();
    const host = new Together(environment(network, "host-id", hostQueue, []));
    const guest = new Together(environment(network, "guest-id", guestQueue, []));
    await host.host();
    await guest.join("host-id");
    await settle();

    // YTM's "Add to queue" from an album menu: several ADD_ITEMS rows in one dispatch.
    hostQueue.userAdds(["x", "y"], 2);
    await settle();
    expect(hostQueue.ids()).toEqual(["a", "b", "x", "y"]);
    expect(host.queue!.videoList.map((video) => video.videoId)).toEqual(["a", "b", "x", "y"]);
    expect(guestQueue.ids()).toEqual(["a", "b", "x", "y"]);
    host.stop();
    guest.stop();
  });

  test("one guest's dropped connection leaves the session running", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a"]);
    const guestQueue = fakeQueue();
    const toasts: string[] = [];
    const host = new Together(environment(network, "host-id", hostQueue, toasts));
    const guest = new Together(environment(network, "guest-id", guestQueue, []));
    await host.host();
    await guest.join("host-id");
    await settle();
    expect(Object.keys(host.profiles).sort()).toEqual(["guest-id", "host-id"]);

    // A network blip closes that guest's data connection; PeerJS reports the peer, not the session.
    network.host!.peerCloses("guest-id");
    await settle();
    expect(host.mode).toBe("host");
    expect(host.queue).toBeDefined();
    expect(host.profiles["guest-id"]).toBeUndefined();
    expect(toasts).toContain("guest-id left Music Together");
    expect(toasts).not.toContain("Music Together disconnected");
    host.stop();
    guest.stop();
  });

  test("with host-only, a guest's change is refused and the host's queue sent back", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a"]);
    const guestQueue = fakeQueue();
    const host = new Together(environment(network, "host-id", hostQueue, []));
    const guest = new Together(environment(network, "guest-id", guestQueue, []));
    await host.host();
    await guest.join("host-id");
    await host.setPermission("host-only");
    await settle();
    expect(guest.permission).toBe("host-only");
    guestQueue.userAdds("b");
    await settle();
    expect(hostQueue.ids()).toEqual(["a"]);
    expect(guestQueue.ids()).toEqual(["a"]);
    host.stop();
    guest.stop();
  });

  test("a malformed peer event is ignored instead of dropping the session", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a", "b"]);
    const host = new Together(environment(network, "host-id", hostQueue, []));
    const guest = new Together(environment(network, "guest-id", fakeQueue(), []));
    await host.host();
    await guest.join("host-id");
    await settle();
    const fromGuest = network.guests[0]!;

    // A guest that sends frames without their payload must not throw inside the
    // async listener, and must not touch the queue.
    fromGuest.sendRaw({ type: "SET_INDEX" });
    fromGuest.sendRaw({ type: "ADD_SONGS" });
    fromGuest.sendRaw({ type: "ADD_SONGS", payload: { videoList: "nope" } });
    fromGuest.sendRaw({ type: "REMOVE_SONG", payload: { index: -1 } });
    fromGuest.sendRaw({ type: "MOVE_SONG", payload: { fromIndex: -1, toIndex: 0 } });
    fromGuest.sendRaw({ type: "MOVE_SONG", payload: {} });
    fromGuest.sendRaw({ type: "IDENTIFY" });
    await settle();

    expect(host.mode).toBe("host");
    expect(hostQueue.ids()).toEqual(["a", "b"]);
    expect(host.queue!.videoList.map((video) => video.videoId)).toEqual(["a", "b"]);
    host.stop();
    guest.stop();
  });

  test("a guest's volume drag does not seek the host, but the seek bar does", async () => {
    const network = new Network();
    const hostPlayer = new FakePlayer();
    const guestPlayer = new FakePlayer();
    const hostQueue = fakeQueue(["a"]);
    const host = new Together(environment(network, "host-id", hostQueue, [], { player: hostPlayer, permission: "all" }));
    const guest = new Together(environment(network, "guest-id", fakeQueue(), [], { player: guestPlayer }));

    // YTM's volume slider contains its own paper-progress track; the seek bar is #progress-bar.
    const volume = progressBar("volume-slider");
    const seek = progressBar("progress-bar");
    vi.stubGlobal("document", {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => undefined,
      querySelectorAll: (selector: string) => (selector === "tp-yt-paper-progress" ? [volume, seek] : []),
    });

    await host.host();
    await guest.join("host-id");
    await settle();
    expect(guest.permission).toBe("all");

    guestPlayer.time = 0;
    hostPlayer.time = 0;
    (volume._update as (value: number) => void)(50);
    await settle();
    expect(hostPlayer.time).toBe(0);

    (seek._update as (value: number) => void)(50);
    await settle();
    expect(hostPlayer.time).toBe(50);
    host.stop();
    guest.stop();
  });

  test("the host's play/pause reaches the guests at once", async () => {
    const network = new Network();
    const hostPlayer = new FakePlayer();
    const guestPlayer = new FakePlayer();
    const host = new Together(environment(network, "host-id", fakeQueue(["a"]), [], { player: hostPlayer }));
    const guest = new Together(environment(network, "guest-id", fakeQueue(), [], { player: guestPlayer }));
    await host.host();
    await guest.join("host-id");
    await settle();
    // Play/pause is only reported once the host is no longer applying a guest edit.
    await releaseGate();
    expect(guestPlayer.state).toBe(1);

    hostPlayer.state = 2;
    hostPlayer.emit("onStateChange");
    await settle();
    expect(guestPlayer.state).toBe(2);

    // Nothing polls the player: a guest that is already in that state hears nothing
    // until the next real change.
    hostPlayer.state = 1;
    hostPlayer.emit("onStateChange");
    await settle();
    expect(guestPlayer.state).toBe(1);
    host.stop();
    guest.stop();
  });

  test("stopping while hosting waits for PeerJS destroys the peer and sets nothing up", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a"]);
    const toasts: string[] = [];
    const connection = new PendingConnection("host-id", network);
    const host = new Together({ ...environment(network, "host-id", hostQueue, toasts), createConnection: () => connection });
    const hosting = host.host();
    expect(host.connecting).toBe(true);
    host.stop();
    expect(connection.disconnects).toBe(1);
    expect(host.connecting).toBe(false);
    connection.open();
    expect(await hosting).toBe(false);
    // No queue injection: YTM's own changes apply as usual.
    hostQueue.userAdds("b");
    expect(hostQueue.ids()).toEqual(["a", "b"]);
    expect(host.queue).toBeUndefined();
    expect(toasts).toEqual([]);
  });

  test("a guest stopped while joining leaves YTM's queue alone", async () => {
    const network = new Network();
    const hostQueue = fakeQueue(["a"]);
    const guestQueue = fakeQueue(["mine"]);
    const guest = new Together(environment(network, "guest-id", guestQueue, []));
    // The guest stops while its IDENTIFY is on the way to the host.
    const host = new Together({ ...environment(network, "host-id", hostQueue, []), toast: () => guest.stop() });
    await host.host();
    expect(await guest.join("host-id")).toBe(false);
    await settle();
    expect(guestQueue.ids()).toEqual(["mine"]);
    expect(guest.mode).toBe("disconnected");
    host.stop();
  });

  test("a join still waiting for PeerJS is not connected as a host", async () => {
    const network = new Network();
    const connection = new PendingConnection("guest-id", network);
    const guest = new Together({ ...environment(network, "guest-id", fakeQueue(), []), createConnection: () => connection });
    const joining = guest.join("host-id");
    await settle();
    // An open signalling socket is not a session: only connect() claims the guest role.
    expect(guest.mode).toBe("disconnected");
    connection.open();
    expect(await joining).toBe(true);
    expect(guest.mode).toBe("guest");
    guest.stop();
  });

  test("hosting fails after a while when PeerJS never opens", async () => {
    vi.useFakeTimers();
    try {
      const network = new Network();
      const toasts: string[] = [];
      const connection = new PendingConnection("host-id", network);
      const host = new Together({ ...environment(network, "host-id", fakeQueue(), toasts), createConnection: () => connection });
      const hosting = host.host();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await hosting).toBe(false);
      expect(toasts).toEqual(["Failed to host Music Together"]);
      expect(connection.disconnects).toBe(1);
      expect(host.connecting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A connection whose PeerJS peer opens only when told to. */
class PendingConnection extends FakeConnection {
  disconnects = 0;
  #open!: () => void;
  #ready = new Promise<void>((resolve) => (this.#open = resolve));
  open() {
    this.#open();
  }
  override async waitForReady() {
    await this.#ready;
    return super.waitForReady();
  }
  override disconnect() {
    this.disconnects++;
    super.disconnect();
  }
}

describe("Listen Together rooms", () => {
  test("hosting opens a room and publishes the current track and upcoming queue", async () => {
    const hostQueue = fakeQueue(["a", "b"], 0);
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { player, room }));
    expect(await host.host()).toBe(true);
    await settle();

    expect(host.room).toBe(room);
    expect(host.roomCode).toBe("ROOM1234");
    expect(host.roomInviteLink).toBe("https://metrolist.cc/listen?code=ROOM1234");
    expect(host.isRoomHost).toBe(true);
    expect(host.roomMembers.map((member) => member.username)).toEqual(["host-id"]);
    // The host's own room tracks show the host, not "Unknown User".
    expect(host.profileFor("host")?.name).toBe("host-id");

    // The track carries the player's metadata; the queue is the rows after it.
    const change = room.published.find((action) => action.action === "change_track");
    expect(change).toMatchObject({
      trackId: "a",
      trackInfo: { id: "a", title: "Track A", artist: "Artist A", duration: 200000 },
      queue: [{ id: "b" }],
    });
    // The change_track carries the queue; a redundant sync_queue would be a no-op.
    expect(room.published.some((action) => action.action === "sync_queue")).toBe(false);
    expect(room.published.find((action) => action.action === "set_volume")).toMatchObject({ volume: 0.5 });

    player.volume = 80;
    player.emit("onVolumeChange", { volume: 80, muted: false });
    await settle();
    expect(room.published.at(-1)).toMatchObject({ action: "set_volume", volume: 0.8 });

    host.stop();
    expect(room.left).toBe(true);
    expect(host.roomCode).toBe("");
  });

  test("room members join the same connected-users list, without duplicating the host", async () => {
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room }));
    await host.host();
    await settle();

    // The FakeRoom's host has the same display name as the PeerJS profile.
    expect(host.participants.map((person) => person.name)).toEqual(["host-id"]);

    room.users = [...room.users, { userId: "metrolist-guest", username: "Metrolist Guest", isHost: false, isConnected: true }];
    room.emit("members", room.users);
    expect(host.participants.map((person) => person.name)).toEqual(["host-id", "Metrolist Guest"]);
    expect(host.participants[1]).toMatchObject({ roomUserId: "metrolist-guest", host: false, connected: true });

    // The same account on a Metrolist device has the same name as the host; it
    // is still a separate person and must be listed.
    room.users = [...room.users, { userId: "same-name", username: "host-id", isHost: false, isConnected: true }];
    room.emit("members", room.users);
    expect(host.participants.map((person) => person.name)).toEqual(["host-id", "Metrolist Guest", "host-id"]);
    expect(host.participants[2]).toMatchObject({ roomUserId: "same-name", host: false });

    room.users = room.users.map((member) => (member.userId === "metrolist-guest" ? { ...member, isConnected: false } : member));
    room.emit("members", room.users);
    expect(host.participants[1]).toMatchObject({ connected: false });
    host.stop();
  });

  test("the host is prompted for room joins and decides them", async () => {
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room }));
    await host.host();
    await settle();

    room.emit("joinRequest", { userId: "guest-1", username: "Guest One" });
    expect(host.joinRequests).toEqual([{ userId: "guest-1", username: "Guest One" }]);

    const before = room.published.length;
    host.approveJoin("guest-1");
    expect(host.joinRequests).toEqual([]);
    expect(room.approved).toEqual(["guest-1"]);
    // join_approved carries the live state; approving must not reset the room.
    expect(room.published.length).toBe(before);

    room.emit("joinRequest", { userId: "guest-2", username: "Guest Two" });
    host.rejectJoin("guest-2");
    expect(host.joinRequests).toEqual([]);
    expect(room.rejected).toEqual(["guest-2"]);

    host.kickUser("guest-1");
    expect(room.kicked).toEqual(["guest-1"]);
    host.stop();
  });

  test("auto-approve joins approves guests, but blocked usernames are rejected", async () => {
    const room = new FakeRoom();
    const host = new Together(
      environment(new Network(), "host-id", fakeQueue(["a"], 0), [], {
        room,
        autoApproveJoins: true,
        blockedUsers: ["Blocked Guest"],
      }),
    );
    await host.host();
    await settle();

    room.emit("joinRequest", { userId: "guest-1", username: "Guest One" });
    expect(room.approved).toEqual(["guest-1"]);
    expect(host.joinRequests).toEqual([]);

    // Matching is case-insensitive and ignores surrounding spaces; blocking wins over auto-approve.
    room.emit("joinRequest", { userId: "guest-2", username: "  blocked guest " });
    expect(room.rejected).toEqual(["guest-2"]);
    expect(room.rejectedReasons).toEqual(["user_is_blocked"]);
    expect(room.approved).toEqual(["guest-1"]);
    expect(host.joinRequests).toEqual([]);
    host.stop();

    // Off by default: a blocked request is still rejected, others wait for approval.
    const pendingRoom = new FakeRoom();
    const pending = new Together(
      environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room: pendingRoom, blockedUsers: ["Bad"] }),
    );
    await pending.host();
    await settle();
    pendingRoom.emit("joinRequest", { userId: "guest-3", username: "BAD" });
    pendingRoom.emit("joinRequest", { userId: "guest-4", username: "Okay" });
    expect(pendingRoom.rejected).toEqual(["guest-3"]);
    expect(pendingRoom.rejectedReasons).toEqual(["user_is_blocked"]);
    expect(pendingRoom.approved).toEqual([]);
    expect(pending.joinRequests).toEqual([{ userId: "guest-4", username: "Okay" }]);
    pending.stop();
  });

  test("blocklist kicks matching members with blocked_by_host and drops pending requests", async () => {
    const blocked = ["Guest One"];
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room, blockedUsers: blocked }));
    await host.host();
    await settle();

    room.users = [
      ...room.users,
      { userId: "guest-1", username: "guest one", isHost: false, isConnected: true },
      { userId: "guest-2", username: "Guest Two", isHost: false, isConnected: true },
    ];
    room.emit("members", room.users);
    expect(room.kicked).toEqual(["guest-1"]);
    expect(room.kickedReasons).toEqual(["blocked_by_host"]);

    // A later member update does not kick the same user twice.
    room.emit("members", room.users);
    expect(room.kicked).toEqual(["guest-1"]);

    room.emit("joinRequest", { userId: "guest-3", username: "Other" });
    expect(host.joinRequests).toHaveLength(1);
    blocked.push("Other");
    room.users = [...room.users, { userId: "guest-4", username: "other", isHost: false, isConnected: true }];
    host.applyBlocklist();
    expect(host.joinRequests).toEqual([]);
    expect(room.rejected).toEqual(["guest-3"]);
    expect(room.rejectedReasons).toEqual(["user_is_blocked"]);
    expect(room.kicked).toEqual(["guest-1", "guest-4"]);
    expect(room.kickedReasons).toEqual(["blocked_by_host", "blocked_by_host"]);
    host.stop();
  });

  test("blocked suggestions are rejected even with automatic approval on", async () => {
    const room = new FakeRoom();
    const host = new Together(
      environment(new Network(), "host-id", fakeQueue(["a"], 0), [], {
        room,
        autoApproveSuggestions: true,
        blockedUsers: ["Blocked Guest"],
      }),
    );
    await host.host();
    await settle();
    room.emit("suggestionReceived", {
      suggestionId: "blocked",
      fromUserId: "guest-1",
      fromUsername: " blocked guest ",
      trackInfo: { id: "c", title: "C", artist: "Z", duration: 123 },
    });
    expect(room.approvedSuggestions).toEqual([]);
    expect(room.rejectedSuggestions).toEqual(["blocked"]);
    expect(host.pendingSuggestions).toEqual([]);
    host.stop();
  });

  test("a member joining or leaving does not reset the room's timeline", async () => {
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a", "b"], 0), [], { room }));
    await host.host();
    await settle();
    const changes = room.published.filter((action) => action.action === "change_track").length;

    room.users = [...room.users, { userId: "guest", username: "Guest", isHost: false, isConnected: true }];
    room.emit("members", room.users);
    room.users = room.users.filter((user) => user.userId !== "guest");
    room.emit("members", room.users);
    await settle();

    // change_track restarts the server's timeline, so joins/leaves must not send it.
    expect(room.published.filter((action) => action.action === "change_track")).toHaveLength(changes);
    host.stop();
  });

  test("an empty sync_queue clears the guest's upcoming rows", async () => {
    const guestQueue = fakeQueue();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 1000,
      lastUpdate: 0,
      volume: 1,
      queue: [{ id: "b", title: "B", artist: "Y", duration: 100000 }],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", guestQueue, [], { room }));
    await guest.join("ROOM1234");
    await settle();
    expect(guestQueue.ids()).toEqual(["a", "b"]);

    room.emit("playback", { action: "sync_queue", queue: [] }, "host");
    await settle();
    expect(guestQueue.ids()).toEqual(["a"]);
    guest.stop();
  });

  test("a drift report nudges the guest to the server's timeline", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 42000,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.time).toBe(42);

    room.emit("drift", { positionMs: 45000, capturedAtServerTime: 100, driftMs: -500 });
    await settle();
    // The server reported the guest 500 ms ahead of the room; apply the correction.
    expect(player.time).toBe(45.5);
    guest.stop();
  });

  test("a change_track barrier waits for buffer_complete and keeps later host actions", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 1000,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    const buffered = room.buffered.length;

    room.emit(
      "playback",
      {
        action: "change_track",
        trackId: "c",
        trackInfo: { id: "c", title: "C", artist: "Z", duration: 180000 },
        revision: 2,
        replaceQueue: true,
        queue: [],
      },
      "host",
    );
    // The server waits for buffer_ready before it sends buffer_complete.
    expect(room.buffered).toHaveLength(buffered);
    player.video.video_id = "c";
    player.state = 3;
    player.emit("videodatachange", "dataloaded");
    room.emit("bufferWait", { trackId: "c", waitingFor: ["room-guest"] });
    expect(room.buffered).toEqual([]);
    player.state = 1;
    player.emit("onStateChange");
    player.emit("videodatachange", "dataloaded");
    await settle();
    expect(room.buffered).toEqual([{ trackId: "c", trackRevision: 2 }]);
    expect(player.state).toBe(2);
    expect(player.time).toBe(0);

    // Host actions during the barrier update its target without touching the player.
    room.emit("playback", { action: "play", trackId: "c", position: 5000, serverTime: 10 }, "host");
    room.emit("playback", { action: "seek", trackId: "c", position: 12000, serverTime: 20 }, "host");
    room.emit("playback", { action: "pause", trackId: "c", position: 12000, serverTime: 30 }, "host");
    expect(player.state).toBe(2);
    expect(player.time).toBe(0);

    // Completion for another track is ignored; the matching one applies the latest timeline.
    room.emit("bufferComplete", { trackId: "other" });
    expect(player.state).toBe(2);
    expect(player.time).toBe(0);
    room.emit("bufferComplete", { trackId: "c" });
    await settle();
    expect(player.state).toBe(2);
    expect(player.time).toBe(12);

    // A same-track restart while already loaded re-acknowledges and waits again.
    room.emit(
      "playback",
      {
        action: "change_track",
        trackId: "c",
        trackInfo: { id: "c", title: "C", artist: "Z", duration: 180000 },
        position: 1000,
        revision: 3,
        replaceQueue: true,
        queue: [],
      },
      "host",
    );
    expect(room.buffered).toContainEqual({ trackId: "c", trackRevision: 3 });
    expect(player.state).toBe(2);
    expect(player.time).toBe(1);
    room.emit("playback", { action: "play", trackId: "c", position: 1000, serverTime: 50 }, "host");
    player.playVideo();
    expect(player.state).toBe(2);
    room.emit("bufferComplete", { trackId: "c" });
    await settle();
    expect(player.state).toBe(1);
    expect(player.time).toBe(1);
    guest.stop();
  });

  test("an unanswered barrier times out, asks for a snapshot and stops holding playback", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();

    vi.useFakeTimers();
    try {
      room.emit(
        "playback",
        {
          action: "change_track",
          trackId: "c",
          trackInfo: { id: "c", title: "C", artist: "Z", duration: 180000 },
          revision: 2,
          replaceQueue: true,
          queue: [],
        },
        "host",
      );
      player.video.video_id = "c";
      player.emit("videodatachange", "dataloaded");
      expect(room.buffered).toContainEqual({ trackId: "c", trackRevision: 2 });
      expect(room.requests).toBe(0);

      vi.advanceTimersByTime(25_000);
      expect(room.requests).toBe(1);

      room.emit("playback", { action: "play", trackId: "c", position: 7000, serverTime: 10 }, "host");
      expect(player.state).toBe(1);
      expect(player.time).toBe(7);
    } finally {
      vi.useRealTimers();
      guest.stop();
    }
  });

  test("a small drift report nudges playback speed instead of seeking", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.now = 1000;
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 10000,
      lastUpdate: 1000,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.time).toBe(10);

    // The guest is 200 ms behind: speed up slightly rather than jump.
    room.emit("drift", { positionMs: 10000, capturedAtServerTime: 1000, driftMs: -200 });
    expect(player.time).toBe(10);
    expect(player.rate).toBeCloseTo(1.01, 4);

    // Pausing cancels the soft correction and restores the normal rate.
    room.emit("playback", { action: "pause", trackId: "a", position: 10000, serverTime: 1000 }, "host");
    expect(player.rate).toBe(1);
    guest.stop();
  });

  test("a muted guest stays muted when the host changes volume", async () => {
    const player = new FakePlayer();
    player.volume = 50;
    player.muted = true;
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 0.4,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.volume).toBe(50);
    expect(player.muted).toBe(true);

    room.emit("playback", { action: "set_volume", volume: 0.8 }, "host");
    expect(player.volume).toBe(50);
    expect(player.muted).toBe(true);

    player.unMute();
    room.emit("playback", { action: "set_volume", volume: 0.8 }, "host");
    expect(player.volume).toBe(80);
    guest.stop();
  });

  test("the host tags play/pause/seek with a host sequence", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { player, room }));
    await host.host();
    await settle();
    const before = room.published.filter((action) => action.action === "play" || action.action === "pause").length;

    player.state = 2;
    player.emit("onStateChange");
    await settle();
    player.state = 1;
    player.emit("onStateChange");
    await settle();

    const actions = room.published.filter((action) => action.action === "play" || action.action === "pause").slice(before);
    expect(actions).toHaveLength(2);
    expect(actions[0]!.hostSequence).toBeGreaterThan(0);
    expect(actions[1]!.hostSequence).toBeGreaterThan(actions[0]!.hostSequence!);
    host.stop();
  });

  test("a sampled clock is sent with the change_track", async () => {
    const room = new FakeRoom();
    room.now = 1_700_000_000_000;
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room, player: new FakePlayer() }));
    await host.host();
    await settle();

    expect(room.published.find((action) => action.action === "change_track")).toMatchObject({
      capturedAtServerTime: 1_700_000_000_000,
    });
    host.stop();
  });

  test("a change_track with no position starts the guest at 0, paused", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 42000,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.time).toBe(42);

    room.emit(
      "playback",
      {
        action: "change_track",
        trackId: "c",
        trackInfo: { id: "c", title: "C", artist: "Z", duration: 180000 },
        revision: 2,
        replaceQueue: true,
        queue: [],
      },
      "host",
    );
    player.video.video_id = "c";
    player.emit("videodatachange", "dataloaded");
    await settle();

    // The server zeroes and pauses every change_track; carry neither the old
    // position nor a playing state until the host's play arrives.
    expect(player.time).toBe(0);
    expect(player.state).toBe(2);
    expect(room.buffered).toContainEqual({ trackId: "c", trackRevision: 2 });
    guest.stop();
  });

  test("server suggestions update both transports without replaying the host's own queue", async () => {
    const hostQueue = fakeQueue(["past", "a", "b"], 1);
    const player = new FakePlayer();
    const room = new FakeRoom();
    const network = new Network();
    const peerQueue = fakeQueue();
    const host = new Together(environment(network, "host-id", hostQueue, [], { player, room }));
    const peer = new Together(environment(network, "peer-id", peerQueue, []));
    await host.host();
    await peer.join("host-id");
    await settle();
    const before = room.published.length;
    const trackInfo = { id: "c", title: "C", artist: "Z", duration: 123 };
    room.emit("playback", { action: "queue_add", trackInfo, insertNext: true }, "host");
    room.emit("playback", { action: "sync_queue", queue: [], originUserId: "room-host" }, "host");
    await settle();
    expect(hostQueue.ids()).toEqual(["past", "a", "c", "b"]);
    expect(peerQueue.ids()).toEqual(hostQueue.ids());
    expect(hostQueue.selected()).toBe(1);
    expect(room.published).toHaveLength(before);
    room.emit("playback", { action: "queue_remove", trackId: "b" }, "host");
    room.emit("playback", { action: "queue_add", trackInfo }, "host");
    await settle();
    expect(hostQueue.ids()).toEqual(["past", "a", "c", "c"]);
    peer.stop();
    host.stop();
  });

  test("guest applies canonical queue updates, skips, and rejects stale equal revisions", async () => {
    const queue = fakeQueue();
    const player = new FakePlayer();
    const room = new FakeRoom();
    const a = { id: "a", title: "A", artist: "X", duration: 200000 };
    const b = { ...a, id: "b" };
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "host",
      users: [],
      currentTrack: a,
      queue: [a],
      revision: 1,
      isPlaying: true,
      position: 0,
      lastUpdate: 100,
      volume: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", queue, [], { player, room }));
    await guest.join("ROOM1234");
    expect(queue.applied.some((event) => event.type === "SET_INDEX")).toBe(false);
    await settle();
    expect(queue.applied.filter((event) => event.type === "SET_INDEX")).toHaveLength(1);
    room.emit("playback", { action: "queue_add", revision: 2, queue: [b, a] }, "host");
    expect(room.guestPlayback?.()?.queue.map((track) => track.id)).toEqual(["a"]);
    await settle();
    expect(queue.ids()).toEqual(["a", "b", "a"]);
    expect(room.guestPlayback?.()?.queue.map((track) => track.id)).toEqual(["b", "a"]);
    room.emit("playback", { action: "skip_next" }, "host");
    player.video.video_id = "b";
    room.emit("playback", { action: "skip_prev" }, "host");
    player.video.video_id = "a";
    expect([player.nextCalls, player.previousCalls]).toEqual([1, 1]);
    room.emit("playback", { action: "queue_remove", revision: 3, queue: [b] }, "host");
    room.emit("playback", { action: "queue_clear", revision: 3, serverTime: 90 }, "host");
    room.emit("sync", { ...room.joinState, revision: 3, lastUpdate: 90 });
    await settle();
    expect(queue.ids()).toEqual(["a", "b"]);
    room.emit("playback", { action: "queue_clear", revision: 4 }, "host");
    await settle();
    expect(queue.ids()).toEqual(["a"]);
    guest.stop();
  });

  test("a real track change sends one change_track and restores the timeline", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a", "b"], 0), [], { player, room }));
    await host.host();
    await settle();

    player.video.video_id = "b";
    player.time = 5;
    player.state = 1;
    player.emit("videodatachange", "dataloaded");
    await settle();
    player.emit("videodatachange", "other");
    await settle();

    const changes = room.published.filter((action) => action.action === "change_track");
    expect(changes).toHaveLength(2); // the initial track, then b
    expect(changes.at(-1)).toMatchObject({ trackId: "b" });
    // change_track resets the server to 0/paused; the host's play follows at once.
    expect(room.published.at(-1)).toMatchObject({ action: "play", trackId: "b", position: 5000 });
    host.stop();
  });

  test("a host republishes duplicate occurrences and replays of the same track", async () => {
    const hostQueue = fakeQueue(["a", "a"], 0);
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { player, room }));
    await host.host();
    await settle();

    // Replaying the same occurrence is a fresh room timeline.
    player.emit("videodatachange", "dataloaded");
    await settle();
    // Moving to the second occurrence of the same id consumes the remaining row.
    hostQueue.store.dispatch({ type: "SET_INDEX", payload: 1 });
    await settle();
    player.emit("videodatachange", "dataloaded");
    await settle();

    const changes = room.published.filter((action) => action.action === "change_track");
    expect(changes.map((action) => action.trackId)).toEqual(["a", "a", "a"]);
    expect(changes.map((action) => action.queue?.length)).toEqual([1, 1, 0]);
    host.stop();
  });

  test("host queue publications carry the current track id and the original source title", async () => {
    const hostQueue = fakeQueue(["a"], 0);
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { room, player: new FakePlayer() }));
    await host.host();
    await settle();

    hostQueue.store.dispatch({ type: "SET_HEADER", payload: { subtitle: { runs: [{ text: "Road trip" }] } } });
    hostQueue.userAdds("c");
    await settle();
    expect(room.published.find((action) => action.action === "sync_queue")).toMatchObject({
      action: "sync_queue",
      trackId: "a",
      queueTitle: "Road trip",
      queue: [{ id: "c" }],
    });
    host.stop();
  });

  test("a paused host seek is published to the room", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { player, room }));
    await host.host();
    await settle();

    player.state = 2;
    player.emit("onStateChange");
    await settle();
    player.time = 42;
    player.emit("onVideoProgress", 42);
    await settle();

    const seek = room.published.find((action) => action.action === "seek");
    expect(seek).toMatchObject({ action: "seek", trackId: "a", position: 42000 });
    expect(seek?.hostSequence).toBeGreaterThan(0);
    host.stop();
  });

  test("clearing the host queue or removing its last track pauses the room", async () => {
    const hostQueue = fakeQueue(["a", "b"], 0);
    const player = new FakePlayer();
    player.time = 12;
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { player, room }));
    await host.host();
    await settle();

    hostQueue.store.dispatch({ type: "CLEAR" });
    await settle();
    const afterClear = room.published.slice(-2);
    expect(afterClear[0]).toMatchObject({ action: "pause", trackId: "a", position: 12000 });
    expect(afterClear[1]).toMatchObject({ action: "sync_queue", queue: [] });
    expect(afterClear[1]).not.toHaveProperty("trackId");
    const count = room.published.length;
    player.emit("onStateChange");
    player.emit("onVideoProgress", 13);
    expect(room.published).toHaveLength(count);
    host.stop();

    const lastQueue = fakeQueue(["a"], 0);
    const lastRoom = new FakeRoom();
    const lastHost = new Together(environment(new Network(), "host-id", lastQueue, [], { player, room: lastRoom }));
    await lastHost.host();
    await settle();
    lastQueue.store.dispatch({ type: "REMOVE_ITEM", payload: 0 });
    await settle();
    expect(lastRoom.published.some((action) => action.action === "pause" && action.trackId === "a")).toBe(true);
    expect(lastRoom.published.at(-1)).toMatchObject({ action: "sync_queue", queue: [] });
    lastHost.stop();
  });

  test("a room host is forced to 1x playback speed", async () => {
    const player = new FakePlayer();
    player.rate = 1.5;
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { player, room }));
    await host.host();
    await settle();
    expect(player.rate).toBe(1);
    player.rate = 1.75;
    player.emit("onPlaybackRateChange");
    expect(player.rate).toBe(1);

    player.rate = 1.25;
    player.emit("onVideoProgress", 5);
    await settle();
    expect(player.rate).toBe(1);
    host.stop();
  });

  test("a room join stays pending until the host approves, with no timeout", async () => {
    const room = new PendingRoom();
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { room }));
    const joining = guest.join("ROOM1234");
    await settle();

    expect(guest.pendingApproval).toBe(true);
    expect(guest.pendingCode).toBe("ROOM1234");
    // Still waiting, not failed; the UI shows the pending state.
    expect(guest.mode).toBe("disconnected");

    room.approve();
    await expect(joining).resolves.toBe(true);
    expect(guest.pendingApproval).toBe(false);
    expect(guest.pendingCode).toBe("");
    expect(guest.mode).toBe("guest");
    guest.stop();
  });

  test("a host reorder moves rows without reloading the current song", async () => {
    const guestQueue = fakeQueue();
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 1000,
      lastUpdate: 0,
      volume: 1,
      queue: [
        { id: "b", title: "B", artist: "Y", duration: 100000 },
        { id: "c", title: "C", artist: "Z", duration: 100000 },
      ],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", guestQueue, [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(guestQueue.ids()).toEqual(["a", "b", "c"]);
    const before = guestQueue.applied.length;

    room.emit(
      "playback",
      {
        action: "sync_queue",
        queue: [
          { id: "c", title: "C", artist: "Z", duration: 100000 },
          { id: "b", title: "B", artist: "Y", duration: 100000 },
        ],
      },
      "host",
    );
    await settle();

    expect(guestQueue.ids()).toEqual(["a", "c", "b"]);
    expect(guestQueue.selected()).toBe(0);
    // A move, not a full UPDATE_ITEMS replacement that would reload the song.
    const applied = guestQueue.applied.slice(before).map((event) => event.type);
    expect(applied).toContain("MOVE_ITEM");
    expect(applied).not.toContain("UPDATE_ITEMS");
    guest.stop();
  });

  test("a room guest asks for a sync at track end and cannot replay on its own", async () => {
    const player = new FakePlayer();
    player.state = 1;
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();

    player.state = 0;
    player.emit("onStateChange");
    expect(room.requests).toBe(1);
    player.state = -1;
    player.emit("onStateChange");
    player.emit("videodatachange", "dataloaded");
    expect(player.state).toBe(-1);
    player.state = 0;
    player.emit("onStateChange");
    room.emit("sync", { ...room.joinState, position: 200_000 });
    expect(player.state).toBe(0);
    expect(room.requests).toBe(1);
    // YTM's ended-state play attempt is blocked; the host's change decides.
    player.playVideo();
    expect(player.state).toBe(0);

    player.state = 1;
    player.emit("onStateChange");
    player.state = 0;
    player.emit("onStateChange");
    expect(room.requests).toBe(2);

    // A host repeat/change still plays through the plugin's own path.
    room.emit("playback", { action: "play", trackId: "a", position: 0 }, "host");
    expect(player.state).toBe(1);
    guest.stop();
  });

  test("an expired guest session restores local queue editing", async () => {
    const queue = fakeQueue();
    const room = new FakeRoom();
    const guest = new Together(environment(new Network(), "guest-id", queue, [], { room }));
    await guest.join("ROOM1234");
    queue.userAdds("locked");
    expect(queue.ids()).toEqual([]);
    room.emit("closed", "Session expired");
    queue.userAdds("free");
    expect(queue.ids()).toEqual(["free"]);
    expect(guest.mode).toBe("disconnected");
  });

  test("reconnecting as a guest releases PeerJS hosting and resets the revision baseline", async () => {
    const room = new FakeRoom();
    const player = new FakePlayer();
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { player, room }));
    await host.host();
    await settle();
    room.emit("playback", { action: "play", revision: 45 }, "host");
    room.isHost = false;
    room.emit("room", {
      roomCode: "ROOM1234",
      hostId: "other",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 123 },
      isPlaying: false,
      position: 0,
      lastUpdate: 1,
      queue: [],
      volume: 1,
      revision: 1,
    });
    expect(host.connection).toBeUndefined();
    player.playVideo();
    expect(player.state).toBe(2);
    room.emit("playback", { action: "play", revision: 2, position: 0 }, "host");
    expect(player.state).toBe(1);
    host.stop();
  });

  test("becoming the room host also starts a PeerJS session", async () => {
    const network = new Network();
    const room = new FakeRoom();
    const guest = new Together(environment(network, "guest-id", fakeQueue(), [], { room }));
    await guest.join("ROOM1234");
    await settle();
    expect(guest.id).toBe("");

    room.isHost = true;
    room.emit("hostChanged", "room-guest", "Room Guest");
    await settle();

    expect(guest.room).toBe(room);
    expect(guest.roomCode).toBe("ROOM1234");
    expect(guest.id).toBe("guest-id");
    expect(guest.connection?.mode).toBe("host");

    // Losing the room host again drops the PeerJS host but keeps the room.
    room.isHost = false;
    room.emit("hostChanged", "other-host", "Other Host");
    await settle();
    expect(guest.connection).toBeUndefined();
    expect(guest.id).toBe("");
    expect(guest.roomCode).toBe("ROOM1234");
    guest.stop();
  });

  test("queue owners from a room resolve to the member's name", async () => {
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [
        { userId: "room-host", username: "Metrolist Host", isHost: true, isConnected: true },
        { userId: "room-guest", username: "Room Guest", isHost: false, isConnected: true },
      ],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { room }));
    await guest.join("ROOM1234");
    await settle();

    expect(guest.profileFor("host")?.name).toBe("Metrolist Host");
    expect(guest.profileFor("room-guest")?.name).toBe("Room Guest");
    expect(guest.profileFor("missing")).toBeUndefined();
    guest.stop();
  });

  test("shuffle and repeat are dropped for a room guest", async () => {
    const dispatch = vi.fn();
    const storeDispatch = vi.fn();
    const app = {
      dispatch,
      ytmusicReduxBehavior: { store: { store: { dispatch: storeDispatch } } },
      networkManager: {
        fetch: async (_path: string, body: { videoIds: string[] }) => ({
          queueDatas: body.videoIds.map((videoId) => ({ content: { playlistPanelVideoRenderer: { videoId } } })),
        }),
      },
    };
    vi.stubGlobal("document", {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: (selector: string) => (selector === "ytmusic-app" ? app : selector === "ytmusic-player" ? null : app),
      querySelectorAll: () => [],
    });

    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { room, player: new FakePlayer() }));
    await guest.join("ROOM1234");
    await settle();

    app.dispatch({ type: "SET_SHUFFLE_ENABLED", payload: true });
    app.dispatch({ type: "SET_REPEAT", payload: "ALL" });
    expect(dispatch).not.toHaveBeenCalled();
    app.dispatch({ type: "SOMETHING_ELSE" });
    expect(dispatch).toHaveBeenCalledTimes(1);
    guest.stop();
  });

  test("a room guest cannot control playback, but the host's state still applies", async () => {
    const player = new FakePlayer();
    const guestQueue = fakeQueue();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", guestQueue, [], { player, room, syncHostVolume: false }));
    await guest.join("ROOM1234");
    await settle();

    // Local play/pause, seek, skip and loads are blocked at the API.
    player.state = 2;
    player.playVideo();
    expect(player.state).toBe(2);
    player.time = 0;
    player.seekTo(30);
    expect(player.time).toBe(0);
    player.nextVideo();
    expect(player.nextCalls).toBe(0);
    // The media player's own load path stops the old video and resets the rate.
    player.stopVideo();
    expect(player.stopCalls).toBe(1);
    player.rate = 0.75;
    player.setPlaybackRate(1);
    expect(player.rate).toBe(1);
    player.setPlaybackRate(1.5);
    expect(player.rate).toBe(1);
    player.loadVideoById({ videoId: "other" });
    expect(player.loaded).not.toContain("other");
    // Loading the host's current track is allowed.
    player.loadVideoById({ videoId: "a" });
    expect(player.loaded).toContain("a");
    // Queue edits are swallowed by the queue injection.
    guestQueue.store.dispatch({ type: "CLEAR" });
    expect(guestQueue.ids()).toEqual(["a"]);
    // Volume stays local, as the protocol says.
    player.setVolume(20);
    expect(player.volume).toBe(20);

    // The host's timeline passes the lock.
    room.emit("playback", { action: "play", trackId: "a", position: 42000 }, "host");
    await settle();
    expect(player.time).toBe(42);
    expect(player.state).toBe(1);

    // Stopping the session releases local control.
    guest.stop();
    player.state = 2;
    player.playVideo();
    expect(player.state).toBe(1);
  });

  test("a room guest follows the host volume when enabled, unless locally muted", async () => {
    const player = new FakePlayer();
    player.volume = 50;
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 0.4,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.volume).toBe(40);

    // The host volume is in force: local changes are blocked.
    player.setVolume(70);
    expect(player.volume).toBe(40);

    room.emit("playback", { action: "set_volume", volume: 0.2 }, "host");
    expect(player.volume).toBe(20);

    // A local mute/zero volume wins until the guest unmutes.
    player.volume = 0;
    room.emit("playback", { action: "set_volume", volume: 0.9 }, "host");
    expect(player.volume).toBe(0);
    guest.stop();

    // With the setting off, the guest keeps its own level.
    const quietPlayer = new FakePlayer();
    quietPlayer.volume = 50;
    const quietRoom = new FakeRoom();
    quietRoom.joinState = { ...room.joinState, volume: 0.2 };
    const quiet = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], { player: quietPlayer, room: quietRoom, syncHostVolume: false }),
    );
    await quiet.join("ROOM1234");
    await settle();
    expect(quietPlayer.volume).toBe(50);
    quietPlayer.setVolume(70);
    expect(quietPlayer.volume).toBe(70);
    quiet.stop();
  });

  test("the trusted player API YTM's own UI uses is locked too", async () => {
    const ui = { state: 0, time: 0, loaded: [] as string[] };
    const api = {
      playVideo() {
        ui.state = 1;
      },
      pauseVideo() {
        ui.state = 2;
      },
      seekTo(seconds: number) {
        ui.time = seconds;
      },
      loadVideoById(spec: { videoId?: string }) {
        if (spec.videoId) ui.loaded.push(spec.videoId);
      },
    };
    const app = {
      networkManager: {
        fetch: async (_path: string, body: { videoIds: string[] }) => ({
          queueDatas: body.videoIds.map((videoId) => ({ content: { playlistPanelVideoRenderer: { videoId } } })),
        }),
      },
    };
    const playerHost = { resolvePlayerApi: () => Promise.resolve(api) };
    vi.stubGlobal("document", {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: (selector: string) => (selector === "ytmusic-player" ? playerHost : app),
      querySelectorAll: () => [],
    });

    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: false,
      position: 0,
      lastUpdate: 0,
      volume: 1,
      queue: [],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();

    ui.state = 2;
    api.playVideo();
    expect(ui.state).toBe(2);
    api.seekTo(30);
    expect(ui.time).toBe(0);
    api.loadVideoById({ videoId: "other" });
    expect(ui.loaded).not.toContain("other");
    api.loadVideoById({ videoId: "a" });
    expect(ui.loaded).toContain("a");

    guest.stop();
    api.playVideo();
    expect(ui.state).toBe(1);
  });

  test("joining a code applies the room's track, queue and position", async () => {
    const player = new FakePlayer();
    const guestQueue = fakeQueue();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 42000,
      lastUpdate: 0,
      volume: 0.4,
      queue: [{ id: "b", title: "B", artist: "Y", duration: 100000 }],
      revision: 1,
    };
    const guest = new Together(environment(new Network(), "guest-id", guestQueue, [], { player, room }));

    expect(await guest.join("ROOM1234")).toBe(true);
    await settle();
    expect(guest.mode).toBe("guest");
    expect(guestQueue.ids()).toEqual(["a", "b"]);
    expect(guestQueue.selected()).toBe(0);
    expect(player.time).toBe(42);
    expect(player.state).toBe(1);
    expect(player.volume).toBe(40);
    room.emit("sync", room.joinState);
    player.emit("videodatachange", "dataloaded");
    expect(room.buffered).toEqual([]);

    guest.stop();
    expect(room.left).toBe(true);
  });

  test("a snapshot older than the applied revision is ignored", async () => {
    const player = new FakePlayer();
    const room = new FakeRoom();
    room.joinState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 1000,
      lastUpdate: 10,
      volume: 1,
      queue: [],
      revision: 5,
    };
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { player, room }));
    await guest.join("ROOM1234");
    await settle();
    expect(player.time).toBe(1);

    room.emit("sync", {
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 9000,
      lastUpdate: 100,
      volume: 1,
      queue: [],
      revision: 4,
    });
    await settle();
    expect(player.time).toBe(1);

    room.emit("sync", {
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 9000,
      lastUpdate: 200,
      volume: 1,
      queue: [],
      revision: 6,
    });
    await settle();
    expect(player.time).toBe(9);
    guest.stop();
  });

  test("a room guest follows the host", async () => {
    const player = new FakePlayer();
    const guestQueue = fakeQueue();
    const room = new FakeRoom();
    const guest = new Together(environment(new Network(), "guest-id", guestQueue, [], { player, room }));
    await guest.join("https://metrolist.cc/listen?code=ROOM1234");
    await settle();

    room.emit(
      "playback",
      {
        action: "change_track",
        trackId: "c",
        trackInfo: { id: "c", title: "C", artist: "Z", duration: 180000 },
        position: 10000,
        queue: [],
      },
      "host",
    );
    // YTM loads the host's track, then the room timeline lands on it.
    player.video.video_id = "c";
    player.emit("videodatachange", "dataloaded");
    await settle();
    expect(guestQueue.ids()).toEqual(["c"]);
    expect(player.time).toBe(10);
    // The host owns playback: a room guest follows and sends no actions.
    expect(room.published).toEqual([]);

    guest.stop();
  });
});

describe("song suggestions", () => {
  const track: TrackInfo = { id: "song-1", title: "Song One", artist: "Artist", duration: 180000 };
  const nextTrack: TrackInfo = { id: "song-2", title: "Song Two", artist: "Artist", duration: 150000 };
  const roomState = (room: FakeRoom): RoomState => ({
    roomCode: room.roomCode ?? "ROOM1234",
    hostId: "room-host",
    users: room.users,
    isPlaying: false,
    position: 0,
    lastUpdate: 0,
    volume: 1,
    queue: [],
    revision: 1,
  });

  test("a guest suggests a song, sees it waiting, then gets the outcome", async () => {
    const room = new FakeRoom();
    room.serverFeatures = ["suggestion_ack"];
    const toasts: string[] = [];
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), toasts, { room }));
    await guest.join("ROOM1234");
    await settle();
    expect(guest.canSuggest).toBe(true);

    expect(guest.suggestTrack(track)).toBe(true);
    // Repeated taps coalesce until the server confirms the suggestion.
    expect(guest.suggestTrack(track)).toBe(true);
    expect(room.suggested).toEqual([track]);

    room.emit("suggestionSubmitted", { suggestionId: "sug-1", trackInfo: track });
    expect(guest.submittedSuggestions).toEqual([{ id: "sug-1", trackInfo: track }]);
    expect(toasts).toContain("Suggestion sent to the host");

    room.emit("suggestionApproved", { suggestionId: "sug-1", trackInfo: track });
    expect(guest.submittedSuggestions).toEqual([]);
    expect(toasts).toContain("Your song suggestion was approved");

    guest.suggestTrack(nextTrack);
    room.emit("suggestionSubmitted", { suggestionId: "sug-2", trackInfo: nextTrack });
    room.emit("suggestionRejected", { suggestionId: "sug-2", reason: "not now" });
    expect(guest.submittedSuggestions).toEqual([]);
    expect(toasts).toContain("Your song suggestion was rejected");
    guest.stop();
  });

  test("legacy rooms allow a track to be suggested again without an acknowledgement", async () => {
    const room = new FakeRoom();
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), [], { room }));
    await guest.join("ROOM1234");
    guest.suggestTrack(track);
    guest.suggestTrack(track);
    expect(room.suggested).toEqual([track, track]);
    guest.stop();
  });

  test("an unconfirmed suggestion retries after reconnect with suggestion_ack and clears on duplicate", async () => {
    const room = new FakeRoom();
    room.serverFeatures = ["suggestion_ack"];
    const toasts: string[] = [];
    const guest = new Together(environment(new Network(), "guest-id", fakeQueue(), toasts, { room }));
    await guest.join("ROOM1234");
    await settle();

    guest.suggestTrack(track);
    expect(room.suggested).toEqual([track]);
    // A reconnect room snapshot resends the unconfirmed send.
    room.emit("room", roomState(room));
    expect(room.suggested).toEqual([track, track]);

    room.emit("suggestionSubmitted", { suggestionId: "sug-1", trackInfo: track });
    room.emit("room", roomState(room));
    expect(room.suggested).toHaveLength(2);

    guest.suggestTrack(nextTrack);
    room.emit("suggestionError", {
      action: "suggest",
      trackId: nextTrack.id,
      code: "duplicate_suggestion",
      message: "Already pending",
    });
    expect(toasts).toContain("Suggestion sent to the host");
    guest.stop();
  });

  test("the host keeps a suggestion until the server acknowledges the decision", async () => {
    const room = new FakeRoom();
    room.serverFeatures = ["request_id"];
    const toasts: string[] = [];
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), toasts, { room }));
    await host.host();
    await settle();
    expect(host.canSuggest).toBe(false);

    room.emit("suggestionReceived", {
      suggestionId: "sug-1",
      fromUserId: "guest-1",
      fromUsername: "Guest One",
      trackInfo: track,
    });
    expect(host.pendingSuggestions).toEqual([{ id: "sug-1", fromUserId: "guest-1", fromUsername: "Guest One", trackInfo: track }]);
    expect(toasts).toContain("Guest One suggested Song One");

    expect(host.approveSuggestion("sug-1")).toBe(true);
    expect(room.approvedSuggestions).toEqual(["sug-1"]);
    expect(host.suggestionDecisions["sug-1"]).toBe("approve");
    expect(host.pendingSuggestions).toHaveLength(1);

    room.emit("state", "reconnecting");
    expect(host.suggestionDecisions["sug-1"]).toBeUndefined();
    expect(host.pendingSuggestions).toHaveLength(1);
    room.emit("state", "connected");
    expect(host.approveSuggestion("sug-1")).toBe(true);

    // A failed decision clears the pending send but keeps the row for retry.
    room.emit("suggestionError", {
      action: "approve",
      suggestionId: "sug-1",
      code: "queue_full",
      message: "Queue full",
    });
    expect(host.suggestionDecisions["sug-1"]).toBeUndefined();
    expect(host.pendingSuggestions).toHaveLength(1);
    expect(toasts).toContain("Couldn't approve song suggestion: Queue full");

    expect(host.rejectSuggestion("sug-1", "no")).toBe(true);
    expect(room.rejectedSuggestions).toEqual(["sug-1"]);
    expect(room.rejectedSuggestionReasons).toEqual(["no"]);
    expect(host.suggestionDecisions["sug-1"]).toBe("reject");
    room.emit("suggestionAck", { suggestionId: "sug-1", action: "reject" });
    expect(host.pendingSuggestions).toEqual([]);
    expect(host.suggestionDecisions).toEqual({});
    host.stop();
  });

  test("host auto-approval confirms only after the server ACKs", async () => {
    const room = new FakeRoom();
    room.serverFeatures = ["request_id"];
    const toasts: string[] = [];
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), toasts, { room, autoApproveSuggestions: true }));
    await host.host();
    await settle();

    room.emit("suggestionReceived", {
      suggestionId: "sug-1",
      fromUserId: "guest-1",
      fromUsername: "Guest One",
      trackInfo: track,
    });
    expect(room.approvedSuggestions).toEqual(["sug-1"]);
    expect(host.pendingSuggestions).toHaveLength(1);
    expect(toasts).not.toContain("Song suggestion auto-approved");

    room.emit("suggestionAck", { suggestionId: "sug-1", action: "approve" });
    expect(host.pendingSuggestions).toEqual([]);
    expect(toasts).toContain("Song suggestion auto-approved");

    // Without request ids the row clears as soon as the decision is sent.
    const plainRoom = new FakeRoom();
    const plain = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room: plainRoom }));
    await plain.host();
    await settle();
    plainRoom.emit("suggestionReceived", {
      suggestionId: "sug-2",
      fromUserId: "guest-1",
      fromUsername: "Guest One",
      trackInfo: track,
    });
    expect(plain.approveSuggestion("sug-2")).toBe(true);
    expect(plain.pendingSuggestions).toEqual([]);
    plain.stop();
    host.stop();
  });

  test("a missing suggestion decision clears the row after the server error", async () => {
    const room = new FakeRoom();
    room.serverFeatures = ["request_id"];
    const host = new Together(environment(new Network(), "host-id", fakeQueue(["a"], 0), [], { room }));
    await host.host();
    await settle();
    room.emit("suggestionReceived", {
      suggestionId: "sug-1",
      fromUserId: "guest-1",
      fromUsername: "Guest One",
      trackInfo: track,
    });
    host.approveSuggestion("sug-1");
    room.emit("suggestionError", {
      action: "approve",
      suggestionId: "sug-1",
      code: "suggestion_not_found",
      message: "Not found",
    });
    expect(host.pendingSuggestions).toEqual([]);
    expect(host.suggestionDecisions).toEqual({});
    host.stop();
  });
});

class FakeSessionStore implements RoomSessionStore {
  session: PersistedRoomSession | null;
  loads = 0;
  saves: PersistedRoomSession[] = [];
  clears = 0;
  holdLoad: Promise<void> | undefined;
  holdSave: Promise<void> | undefined;

  constructor(session: PersistedRoomSession | null = null) {
    this.session = session;
  }

  async load(serverUrl: string) {
    this.loads += 1;
    const current = this.session;
    if (this.holdLoad) await this.holdLoad;
    return current && current.serverUrl === serverUrl ? { ...current } : null;
  }

  async save(session: PersistedRoomSession) {
    this.saves.push({ ...session });
    if (this.holdSave) await this.holdSave;
    this.session = { ...session };
  }

  async clear() {
    this.clears += 1;
    this.session = null;
  }
}

const savedSession = (roomCode = "ROOM1234", sessionToken = "saved-token", serverUrl = "wss://test.invalid/ws") => ({
  serverUrl,
  roomCode,
  sessionToken,
});

describe("remembered Listen Together rooms", () => {
  test("saving is opt-in and stores a joined room's session", async () => {
    const disabled = new FakeSessionStore();
    const host = new Together(
      environment(new Network(), "host-id", fakeQueue(), [], {
        room: new FakeRoom(),
        roomSession: disabled,
        rememberRoomSession: false,
      }),
    );
    await host.host();
    await settle();
    expect(disabled.saves).toEqual([]);
    expect(disabled.session).toBeNull();
    host.stop();

    const store = new FakeSessionStore();
    const room = new FakeRoom();
    const guest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );
    await guest.join("ROOM1234");
    await settle();
    expect(store.saves).toEqual([savedSession("ROOM1234", "token")]);
    expect(store.session).toEqual(savedSession("ROOM1234", "token"));
    guest.stop();
  });

  test("explicit leave, kick and expiry clear the stored session", async () => {
    const store = new FakeSessionStore();
    const room = new FakeRoom();
    const host = new Together(
      environment(new Network(), "host-id", fakeQueue(), [], {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );
    await host.host();
    await settle();
    expect(store.session).not.toBeNull();
    host.stop();
    await flush();
    expect(store.session).toBeNull();
    expect(room.left).toBe(true);

    const kickedStore = new FakeSessionStore();
    const kickedRoom = new FakeRoom();
    const guest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room: kickedRoom,
        roomSession: kickedStore,
        rememberRoomSession: true,
      }),
    );
    await guest.join("ROOM1234");
    await settle();
    expect(kickedStore.session).not.toBeNull();
    kickedRoom.emit("kicked", "bye");
    await flush();
    expect(kickedStore.session).toBeNull();
    expect(kickedStore.clears).toBeGreaterThan(0);
    expect(guest.mode).toBe("disconnected");

    const expiredStore = new FakeSessionStore();
    const expiredRoom = new FakeRoom();
    const expired = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room: expiredRoom,
        roomSession: expiredStore,
        rememberRoomSession: true,
      }),
    );
    await expired.join("ROOM1234");
    await settle();
    expiredRoom.emit("closed", "Session expired");
    await flush();
    expect(expiredStore.session).toBeNull();
    expect(expired.mode).toBe("disconnected");
  });

  test("detach keeps the stored session without sending leave_room", async () => {
    const store = new FakeSessionStore();
    const room = new FakeRoom();
    const host = new Together(
      environment(new Network(), "host-id", fakeQueue(), [], {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );
    await host.host();
    await settle();
    const saved = store.session;
    host.detach();
    await flush();
    expect(room.left).toBe(false);
    expect(room.closed).toBe(true);
    expect(store.session).toEqual(saved);
    expect(store.clears).toBe(0);
    expect(host.mode).toBe("disconnected");
  });

  test("resuming restores a guest room from the stored token", async () => {
    const store = new FakeSessionStore(savedSession());
    const room = new FakeRoom();
    const player = new FakePlayer();
    room.resumeState = {
      roomCode: "ROOM1234",
      hostId: "room-host",
      users: [
        { userId: "room-host", username: "Host", isHost: true, isConnected: true },
        { userId: "room-guest", username: "Guest", isHost: false, isConnected: true },
      ],
      currentTrack: { id: "a", title: "A", artist: "X", duration: 200000 },
      isPlaying: true,
      position: 42000,
      lastUpdate: 1,
      volume: 1,
      queue: [{ id: "b", title: "B", artist: "Y", duration: 100000 }],
      revision: 3,
    };
    const queue = fakeQueue();
    const guest = new Together(
      environment(new Network(), "guest-id", queue, [], {
        player,
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );

    await expect(guest.resume()).resolves.toBe(true);
    await settle();
    expect(room.resumedWith).toEqual({ sessionToken: "saved-token", roomCode: "ROOM1234" });
    expect(guest.mode).toBe("guest");
    expect(queue.ids()).toEqual(["a", "b"]);
    expect(player.time).toBe(42);
    expect(player.state).toBe(1);
    expect(store.clears).toBe(0);
    guest.stop();
  });

  test("resuming restores a host room and starts PeerJS hosting", async () => {
    const network = new Network();
    const store = new FakeSessionStore(savedSession());
    const room = new FakeRoom();
    room.resumeIsHost = true;
    const host = new Together(
      environment(network, "host-id", fakeQueue(["a"], 0), [], {
        player: new FakePlayer(),
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );

    await expect(host.resume()).resolves.toBe(true);
    await settle();
    expect(room.resumedWith).toEqual({ sessionToken: "saved-token", roomCode: "ROOM1234" });
    expect(host.mode).toBe("host");
    expect(host.connection?.mode).toBe("host");
    expect(host.id).toBe("host-id");
    host.stop();
  });

  test("an expired resume clears the stored session", async () => {
    const store = new FakeSessionStore(savedSession("ROOM1234", "stale-token"));
    const room = new FakeRoom();
    room.resume = async () => {
      room.emit("closed", "Session expired");
      throw new Error("Session expired");
    };
    const toasts: string[] = [];
    const guest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), toasts, {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );

    await expect(guest.resume()).resolves.toBe(false);
    await flush();
    expect(store.session).toBeNull();
    expect(store.clears).toBeGreaterThan(0);
    expect(guest.mode).toBe("disconnected");
    expect(toasts).toContain("Listen Together room closed: Session expired");
  });

  test("a transient resume failure keeps the stored token for a later launch", async () => {
    const store = new FakeSessionStore(savedSession());
    const room = new FakeRoom();
    room.resumeFailure = new Error("timed out after 20000 ms");
    const toasts: string[] = [];
    const guest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), toasts, {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );

    await expect(guest.resume()).resolves.toBe(false);
    guest.detach();
    await flush();
    expect(store.session).toEqual(savedSession());
    expect(store.clears).toBe(0);
    expect(room.closed).toBe(true);
    expect(room.left).toBe(false);
    expect(toasts).toContain("Couldn't restore the Listen Together room");
    expect(guest.mode).toBe("disconnected");
  });

  test("resume is skipped when the opt-in is off or nothing is stored", async () => {
    const store = new FakeSessionStore(savedSession());
    const room = new FakeRoom();
    const disabled = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room,
        roomSession: store,
        rememberRoomSession: false,
      }),
    );
    await expect(disabled.resume()).resolves.toBe(false);
    expect(store.loads).toBe(0);
    expect(room.resumedWith).toBeUndefined();

    const empty = new FakeSessionStore();
    const emptyGuest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room: new FakeRoom(),
        roomSession: empty,
        rememberRoomSession: true,
      }),
    );
    await expect(emptyGuest.resume()).resolves.toBe(false);
    expect(empty.loads).toBe(1);
  });

  test("a server change clears the stored token and never rebinds it", async () => {
    const oldServer = "wss://old.example/ws";
    const newServer = "wss://new.example/ws";
    let server = oldServer;
    const store = new FakeSessionStore();
    const room = new FakeRoom();
    room.serverUrl = oldServer;
    const env = environment(new Network(), "guest-id", fakeQueue(), [], {
      room,
      roomSession: store,
      rememberRoomSession: true,
    });
    const guest = new Together({ ...env, roomServerUrl: () => server });
    await guest.join("ROOM1234");
    await settle();
    expect(store.saves).toEqual([savedSession("ROOM1234", "token", oldServer)]);

    server = newServer;
    guest.rememberRoomSessionChanged();
    await flush();
    expect(store.session).toBeNull();
    expect(store.clears).toBeGreaterThan(0);
    guest.rememberRoomSessionChanged();
    await flush();
    expect(store.saves).toEqual([savedSession("ROOM1234", "token", oldServer)]);
    guest.stop();
  });

  test("a server change during a pending save clears it instead of rebinding", async () => {
    const oldServer = "wss://old.example/ws";
    const newServer = "wss://new.example/ws";
    let server = oldServer;
    const store = new FakeSessionStore();
    let release!: () => void;
    store.holdSave = new Promise<void>((resolve) => {
      release = resolve;
    });
    const room = new FakeRoom();
    room.serverUrl = oldServer;
    const env = environment(new Network(), "guest-id", fakeQueue(), [], {
      room,
      roomSession: store,
      rememberRoomSession: true,
    });
    const guest = new Together({ ...env, roomServerUrl: () => server });
    await guest.join("ROOM1234");
    await flush(1);
    server = newServer;
    guest.rememberRoomSessionChanged();
    release();
    await flush();
    expect(store.saves).toEqual([savedSession("ROOM1234", "token", oldServer)]);
    expect(store.session).toBeNull();
    expect(store.clears).toBeGreaterThan(0);
    guest.stop();
  });

  test("a server change during a pending load does not resume the old session", async () => {
    const oldServer = "wss://old.example/ws";
    const newServer = "wss://new.example/ws";
    let server = oldServer;
    const store = new FakeSessionStore(savedSession("ROOM1234", "saved-token", oldServer));
    let release!: () => void;
    store.holdLoad = new Promise<void>((resolve) => {
      release = resolve;
    });
    const room = new FakeRoom();
    const env = environment(new Network(), "guest-id", fakeQueue(), [], {
      room,
      roomSession: store,
      rememberRoomSession: true,
    });
    const guest = new Together({ ...env, roomServerUrl: () => server });
    const loading = guest.resume();
    server = newServer;
    guest.rememberRoomSessionChanged();
    release();
    await expect(loading).resolves.toBe(false);
    await flush();
    expect(room.resumedWith).toBeUndefined();
    expect(store.session).toBeNull();
    expect(store.clears).toBeGreaterThan(0);
    expect(guest.mode).toBe("disconnected");
  });

  test("cancelling during a pending load cannot resurrect the session", async () => {
    const store = new FakeSessionStore(savedSession());
    let release!: () => void;
    store.holdLoad = new Promise<void>((resolve) => {
      release = resolve;
    });
    const room = new FakeRoom();
    const guest = new Together(
      environment(new Network(), "guest-id", fakeQueue(), [], {
        room,
        roomSession: store,
        rememberRoomSession: true,
      }),
    );
    const loading = guest.resume();
    guest.stop();
    release();
    await expect(loading).resolves.toBe(false);
    await flush();
    expect(room.resumedWith).toBeUndefined();
    expect(guest.mode).toBe("disconnected");
    expect(store.clears).toBeGreaterThan(0);
  });
});
