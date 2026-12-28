// The v1 REST routes, as a table that drives both request dispatch and the
// OpenAPI document.

import type { PlayerAction } from "@pear/sdk";
import { RATING_NAMES, REPEAT_NAMES, songInfo } from "./song-info.ts";
import type { Backend, BodySchema, Method, NextQueueItem, QueueResponse, Reply, Route, RouteRequest } from "./types.ts";

export const API_VERSION = "v1";
export const API = `/api/${API_VERSION}`;

/** How many repeat modes `switch-repeat` cycles through (NONE → ALL → ONE). */
const REPEAT_MODES = 3;

const NO_CONTENT: Reply = { status: 204 };
const ok = (body: unknown): Reply => ({ status: 200, body });
/** What a v1 page-backed route answers when the page is loading or wedged. */
const PLAYER_UNAVAILABLE = "The player did not answer";
const playerUnavailable: Reply = { status: 502, body: { error: PLAYER_UNAVAILABLE } };

export const rpcPath = (plugin: string, method: string) => `${API}/plugins/${plugin}/${method}`;

export function parseQueueIndex(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** A deprecated path that answers like `route`. */
function alias(path: string, route: Route): Route {
  return { ...route, path, summary: `${route.summary} (deprecated alias of ${route.path.slice(API.length)})` };
}

interface PageCommand {
  method: Method;
  path: string;
  summary: string;
  body?: BodySchema;
  /** Asks the page part; the reply is "no content" once it answers. */
  run(request: RouteRequest): Promise<unknown>;
}

export function createRoutes(backend: Backend): Route[] {
  /** Sends a fixed player action. */
  const playerControl = (path: string, summary: string, action: PlayerAction): Route => ({
    method: "POST",
    path,
    summary,
    handle() {
      backend.control(action);
      return NO_CONTENT;
    },
  });
  /** Sends the player action made from one number in the body. */
  const bodyAction = (path: string, summary: string, field: string, toAction: (value: number) => PlayerAction): Route => ({
    method: "POST",
    path,
    summary,
    body: { [field]: "number" },
    handle({ body }) {
      backend.control(toAction(Number(body[field])));
      return NO_CONTENT;
    },
  });
  const pageCommand = ({ method, path, summary, body, run }: PageCommand): Route => ({
    method,
    path,
    summary,
    ...(body ? { body } : {}),
    async handle(request) {
      await run(request);
      return NO_CONTENT;
    },
  });
  const song: Route = {
    method: "GET",
    path: `${API}/song`,
    summary: "Get the current song",
    handle() {
      const info = songInfo(backend.state(), backend.details());
      return info ? ok(info) : NO_CONTENT;
    },
  };
  const queueRoute: Route = {
    method: "GET",
    path: `${API}/queue`,
    summary: "Get the queue",
    async handle() {
      try {
        const current = await backend.page<QueueResponse | null>("queue");
        return current ? ok(current) : NO_CONTENT;
      } catch {
        return playerUnavailable;
      }
    },
  };

  return [
    {
      method: "POST",
      // Kept outside /api for client compatibility.
      path: "/auth/{id}",
      summary: "Request an access token (asks the user to allow the client the first time)",
      public: true,
      async handle({ params, remoteAddress }) {
        const token = await backend.authorize(params.id!, remoteAddress);
        return token ? ok({ accessToken: token }) : { status: 403 };
      },
    },
    playerControl(`${API}/previous`, "Play the previous song", { type: "previous" }),
    playerControl(`${API}/next`, "Play the next song", { type: "next" }),
    playerControl(`${API}/play`, "Play", { type: "play" }),
    playerControl(`${API}/pause`, "Pause", { type: "pause" }),
    playerControl(`${API}/toggle-play`, "Toggle play/pause", { type: "toggle" }),
    {
      method: "GET",
      path: `${API}/like-state`,
      summary: "Get the like state",
      handle() {
        const { track, like } = backend.state();
        return ok({ state: track ? RATING_NAMES[like] : null });
      },
    },
    pageCommand({ method: "POST", path: `${API}/like`, summary: "Like the song", run: () => backend.page("like", "LIKE") }),
    pageCommand({ method: "POST", path: `${API}/dislike`, summary: "Dislike the song", run: () => backend.page("like", "DISLIKE") }),
    bodyAction(`${API}/seek-to`, "Seek to a position", "seconds", (seconds) => ({ type: "seek", seconds })),
    bodyAction(`${API}/go-back`, "Seek backwards", "seconds", (seconds) => ({ type: "seekBy", seconds: -seconds })),
    bodyAction(`${API}/go-forward`, "Seek forwards", "seconds", (seconds) => ({ type: "seekBy", seconds })),
    {
      method: "GET",
      path: `${API}/shuffle`,
      summary: "Get the shuffle state",
      handle: () => ok({ state: backend.state().shuffle }),
    },
    playerControl(`${API}/shuffle`, "Shuffle the queue", { type: "shuffle" }),
    {
      method: "GET",
      path: `${API}/repeat-mode`,
      summary: "Get the repeat mode",
      handle: () => ok({ mode: REPEAT_NAMES[backend.state().repeat] }),
    },
    {
      method: "POST",
      path: `${API}/switch-repeat`,
      summary: "Advance the repeat mode (NONE → ALL → ONE) `iteration` times",
      body: { iteration: "integer" },
      handle({ body }) {
        const times = Number(body.iteration) % REPEAT_MODES;
        for (let i = 0; i < times; i++) backend.control({ type: "repeat" });
        return NO_CONTENT;
      },
    },
    bodyAction(`${API}/volume`, "Set the volume (0–100)", "volume", (value) => ({ type: "volume", value })),
    {
      method: "GET",
      path: `${API}/volume`,
      summary: "Get the volume state",
      handle() {
        const { volume, muted } = backend.state();
        return ok({ state: volume, isMuted: muted });
      },
    },
    {
      method: "POST",
      path: `${API}/fullscreen`,
      summary: "Enter or leave fullscreen",
      body: { state: "boolean" },
      async handle({ body }) {
        await backend.setFullscreen(body.state === true);
        return NO_CONTENT;
      },
    },
    {
      method: "GET",
      path: `${API}/fullscreen`,
      summary: "Get the fullscreen state",
      async handle() {
        try {
          return ok({ state: await backend.page<boolean>("fullscreen") });
        } catch {
          return playerUnavailable;
        }
      },
    },
    playerControl(`${API}/toggle-mute`, "Toggle mute", { type: "mute" }),
    alias(`${API}/song-info`, song),
    song,
    alias(`${API}/queue-info`, queueRoute),
    queueRoute,
    {
      method: "GET",
      path: `${API}/queue/next`,
      summary: "Get the next song in the queue",
      async handle() {
        // The page projects the five fields this endpoint returns, so the whole
        // raw queue never crosses the bridge (and a missing selection is no
        // content, not the first entry).
        let next: NextQueueItem | null;
        try {
          next = await backend.page<NextQueueItem | null>("queue:next");
        } catch {
          return playerUnavailable;
        }
        return next ? ok(next) : NO_CONTENT;
      },
    },
    pageCommand({
      method: "POST",
      path: `${API}/queue`,
      summary: "Add a song to the queue",
      body: { videoId: "string", insertPosition: { enum: ["INSERT_AT_END", "INSERT_AFTER_CURRENT_VIDEO"], optional: true } },
      run: ({ body }) => backend.page("queue:add", { videoId: body.videoId, insertPosition: body.insertPosition ?? "INSERT_AT_END" }),
    }),
    {
      method: "PATCH",
      path: `${API}/queue/{index}`,
      summary: "Move a song in the queue",
      body: { toIndex: "integer" },
      async handle({ params, body }) {
        const index = parseQueueIndex(params.index);
        if (index === null) return { status: 400, body: { error: "index must be a non-negative integer" } };
        await backend.page("queue:move", { fromIndex: index, toIndex: body.toIndex });
        return NO_CONTENT;
      },
    },
    {
      method: "DELETE",
      path: `${API}/queue/{index}`,
      summary: "Remove a song from the queue",
      async handle({ params }) {
        const index = parseQueueIndex(params.index);
        if (index === null) return { status: 400, body: { error: "index must be a non-negative integer" } };
        await backend.page("queue:remove", index);
        return NO_CONTENT;
      },
    },
    pageCommand({
      method: "PATCH",
      path: `${API}/queue`,
      summary: "Play the song at a queue index",
      body: { index: "integer" },
      run: ({ body }) => backend.page("queue:set-index", body.index),
    }),
    pageCommand({ method: "DELETE", path: `${API}/queue`, summary: "Clear the queue", run: () => backend.page("queue:clear") }),
    {
      method: "GET",
      path: `${API}/plugins`,
      summary: "List the RPC methods of the running plugins",
      handle: () =>
        ok(backend.rpcMethods().map(({ plugin, name, summary }) => ({ plugin, method: name, summary, path: rpcPath(plugin, name) }))),
    },
    {
      method: "POST",
      path: `${API}/plugins/{plugin}/{method}`,
      summary: "Call a plugin's RPC method (see the per-method entries)",
      body: "json",
      handle: ({ params, body }) => backend.callRpc(params.plugin!, params.method!, body),
    },
    {
      method: "POST",
      path: `${API}/search`,
      summary: "Search \u0059\u006f\u0075\u0054\u0075\u0062\u0065 Music (raw innertube response)",
      body: { query: "string", params: "string?", continuation: "string?" },
      async handle({ body }) {
        try {
          return ok(await backend.page("search", body));
        } catch {
          return playerUnavailable;
        }
      },
    },
    {
      method: "POST",
      path: `${API}/loadVideo`,
      summary: "Load a video given its ID",
      body: { videoId: "string" },
      async handle({ body }) {
        const videoId = String(body.videoId);
        if (!videoId) return { status: 400, body: { error: "videoId must not be empty" } };
        await backend.page("video:play", videoId);
        return NO_CONTENT;
      },
    },
    {
      method: "POST",
      path: `${API}/loadPlaylist`,
      summary: "Play a playlist given its ID",
      body: { playlistId: "string" },
      async handle({ body }) {
        await backend.page("video:playlist", body.playlistId);
        return NO_CONTENT;
      },
    },
  ];
}
