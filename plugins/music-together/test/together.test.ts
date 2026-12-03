import type { DataConnection } from "peerjs";
import type { YTPlayerApi } from "@pear/sdk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ConnectionLike, ConnectionListener, ConnectionMode } from "../connection.ts";
import { accountFromMenu } from "../account.ts";
import { Queue } from "../queue.ts";
import type { PlaybackActionPayload, RoomState, UserInfo } from "../listen-together/protocol.ts";
import type { ConnectionState, RoomEvents } from "../listen-together/room.ts";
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
      for (const listener of target.listeners) void listener(structuredClone(event) as ConnectionEventUnion, conn);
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
  actions: PlaybackActionPayload[] = [];
  approved: string[] = [];
  rejected: string[] = [];
  kicked: string[] = [];
  buffered: { trackId: string; trackRevision?: number }[] = [];
  requests = 0;
  left = false;
  joinState: RoomState | undefined;

  async connect() {
    this.state = "connected";
  }

  async createRoom(username: string) {
    this.isHost = true;
    this.roomCode = "ROOM1234";
    this.userId = "room-host";
    this.users = [{ userId: this.userId, username, isHost: true, isConnected: true }];
    this.events.members?.(this.users);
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
    this.events.members?.(this.users);
    return state;
  }

  approveJoin(userId: string) {
    this.approved.push(userId);
  }

  rejectJoin(userId: string) {
    this.rejected.push(userId);
  }

  kickUser(userId: string) {
    this.kicked.push(userId);
  }

  hostPublish(action: PlaybackActionPayload) {
    this.published.push(action);
  }

  guestAction(action: PlaybackActionPayload) {
    this.actions.push(action);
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
    this.left = true;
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
  options: { player?: FakePlayer; permission?: Permission; room?: FakeRoom; syncHostVolume?: boolean } = {},
): TogetherEnvironment {
  return {
    createConnection: () => new FakeConnection(id, network),
    ...(options.room
      ? {
          createRoom: (events) => {
            options.room!.events = events;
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

  test("a Metrolist guest's actions reach the host's queue and player", async () => {
    const hostQueue = fakeQueue(["a", "b"], 0);
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { player, room, permission: "all" }));
    await host.host();
    await settle();

    room.emit("playback", { action: "change_track", trackId: "b" }, "guest");
    await settle();
    expect(hostQueue.selected()).toBe(1);

    room.emit("playback", { action: "seek", position: 42000 }, "guest");
    await settle();
    expect(player.time).toBe(42);

    room.emit("playback", { action: "pause", position: 42000 }, "guest");
    await settle();
    expect(player.state).toBe(2);
    // Other room guests get the pause with the position, not a bare seek.
    expect(room.published.at(-1)).toMatchObject({ action: "pause", position: 42000 });

    host.stop();
  });

  test("with host-only, a room guest's change is refused and the host's state republished", async () => {
    const hostQueue = fakeQueue(["a", "b"], 0);
    const player = new FakePlayer();
    const room = new FakeRoom();
    const host = new Together(environment(new Network(), "host-id", hostQueue, [], { player, room, permission: "host-only" }));
    await host.host();
    await settle();
    const before = room.published.length;
    const changes = room.published.filter((action) => action.action === "change_track").length;

    room.emit("playback", { action: "change_track", trackId: "b" }, "guest");
    room.emit("playback", { action: "seek", position: 42000 }, "guest");
    await settle();

    expect(hostQueue.selected()).toBe(0);
    expect(player.time).toBe(0);
    expect(room.published.length).toBeGreaterThanOrEqual(before);
    // Refusing must not restart the room's timeline.
    expect(room.published.filter((action) => action.action === "change_track")).toHaveLength(changes);
    host.stop();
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
    // The guest acknowledges the loaded track so the server can resync it.
    expect(room.buffered).toContainEqual({ trackId: "a", trackRevision: 0 });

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
    expect(room.actions).toEqual([]);

    guest.stop();
  });
});
