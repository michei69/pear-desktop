import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { lyprio, searchLyrics, type LyprioConfig } from "../providers/lyprio.ts";
import type { SearchQuery } from "../types.ts";

// A dummy 32-byte key; the real one is a CI secret baked in at build time.
const KEY = Buffer.alloc(32, 7).toString("base64");
const CONFIG: LyprioConfig = { baseUrl: "https://lyprio.test", hmacKey: KEY };
// The poll wait is real time; tests want none of it.
const TIMING = { pollIntervalMs: 0, pollJitterMs: 0, pollBudgetMs: 5_000 };

const query: SearchQuery = {
  videoId: "vid1",
  title: "APT.",
  artist: "ROSÉ & Bruno Mars",
  durationSeconds: 178,
  inexact: false,
};

const response = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

const PROTOCOL = { "x-lyprio-protocol": "2" };

/** A fetch that records every call and answers from a queue of handlers. */
function mockFetch(handlers: ((url: string, init?: RequestInit) => Response)[]) {
  const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    calls.push({ url, body: String(init?.body ?? ""), headers: (init?.headers ?? {}) as Record<string, string> });
    const handler = handlers[Math.min(calls.length - 1, handlers.length - 1)]!;
    return Promise.resolve(handler(url, init));
  };
  return Object.assign(fetch as typeof fetch, { calls });
}

const mlx = (overrides: Record<string, unknown> = {}) => ({
  version: 2,
  syncType: "word",
  song: { title: "APT.", artist: "ROSÉ, Bruno Mars", durationMs: 178000 },
  agents: { v1: { type: "person" }, v2: { type: "person" } },
  lines: [
    {
      startMs: 1000,
      endMs: 3000,
      text: "Hello world",
      agent: "v1",
      words: [
        { text: "Hello ", startMs: 1000, endMs: 2000 },
        { text: "world", startMs: 2000, endMs: 3000 },
      ],
    },
    {
      startMs: 4000,
      endMs: 5000,
      text: "Second line",
      agent: "v2",
      words: [
        { text: "Second ", startMs: 4000, endMs: 4500 },
        { text: "line", startMs: 4500, endMs: 5000 },
      ],
      backgroundWords: [{ text: "(ooh)", startMs: 4000, endMs: 4500 }],
    },
  ],
  ...overrides,
});

describe("lyprio", () => {
  test("signs the request and turns a ready MLX result into word-synced lines", async () => {
    const fetch = mockFetch([
      () =>
        response(
          200,
          {
            status: "ready",
            complete: true,
            results: [{ subprovider: "APPLE_MUSIC_OFFLINE", format: "mlx", syncType: "word", lyrics: JSON.stringify(mlx()) }],
          },
          PROTOCOL,
        ),
    ]);
    const result = await searchLyrics(query, fetch, CONFIG, TIMING);

    const { url, body, headers } = fetch.calls[0]!;
    expect(url).toBe("https://lyprio.test/v2/lyrics/search");
    expect(body).toBe(JSON.stringify({ title: "APT.", artist: "ROSÉ & Bruno Mars", duration: 178, videoId: "vid1", allSources: false }));
    expect(headers["X-Lyprio-Protocol"]).toBe("2");
    const expected = createHmac("sha256", Buffer.from(KEY, "base64")).update(`${headers["X-Lyprio-Timestamp"]}\n${body}`).digest("hex");
    expect(headers["X-Lyprio-Signature"]).toBe(expected);

    expect(result?.title).toBe("APT.");
    expect(result?.artists).toEqual(["ROSÉ", "Bruno Mars"]);
    const [first, second] = result!.lines!;
    expect(first).toMatchObject({ startMs: 1000, endMs: 3000, text: "Hello world", alignment: "start" });
    expect(first!.words).toStrictEqual([
      { text: "Hello ", startMs: 1000, endMs: 2000 },
      { text: "world", startMs: 2000, endMs: 3000 },
    ]);
    expect(second).toMatchObject({ startMs: 4000, endMs: 5000, text: "Second line", alignment: "end" });
    expect(second!.background).toStrictEqual([{ text: "(ooh)", startMs: 4000, endMs: 4500 }]);
  });

  test("polls a pending answer until it completes", async () => {
    const fetch = mockFetch([
      () => response(202, { status: "pending", complete: false, retryAfterMs: 0 }, PROTOCOL),
      () =>
        response(
          200,
          { status: "ready", complete: true, results: [{ format: "mlx", syncType: "word", lyrics: JSON.stringify(mlx()) }] },
          PROTOCOL,
        ),
    ]);
    const result = await searchLyrics(query, fetch, CONFIG, TIMING);
    expect(result?.lines?.length).toBe(2);
    expect(fetch.calls).toHaveLength(2);
  });

  test("a confirmed miss widens the search once", async () => {
    const fetch = mockFetch([
      () => response(404, { status: "not_found", complete: true }, PROTOCOL),
      () =>
        response(
          200,
          { status: "ready", complete: true, results: [{ format: "mlx", syncType: "word", lyrics: JSON.stringify(mlx()) }] },
          PROTOCOL,
        ),
    ]);
    const result = await searchLyrics(query, fetch, CONFIG, TIMING);
    expect(JSON.parse(fetch.calls[0]!.body).allSources).toBe(false);
    expect(JSON.parse(fetch.calls[1]!.body).allSources).toBe(true);
    expect(result?.lines?.length).toBe(2);
  });

  test("skips a result for another artist and keeps the next one", async () => {
    const other = JSON.stringify(mlx({ song: { title: "APT.", artist: "Someone Else" } }));
    const ours = JSON.stringify(mlx({ song: { title: "APT.", artist: "ROSÉ, Bruno Mars" }, syncType: "plain" }));
    const fetch = mockFetch([
      () =>
        response(
          200,
          {
            status: "ready",
            complete: true,
            results: [
              { subprovider: "A", format: "mlx", syncType: "word", lyrics: other },
              { subprovider: "B", format: "mlx", syncType: "plain", lyrics: ours },
            ],
          },
          PROTOCOL,
        ),
    ]);
    const result = await searchLyrics(query, fetch, CONFIG, TIMING);
    // The word-synced lookalike is dropped; the plain matching one is all that is left.
    expect(result?.plain).toContain("Hello world");
    expect(result?.lines).toBeUndefined();
  });

  test("reads non-MLX results as LRC or plain text", async () => {
    const lrc = mockFetch([
      () =>
        response(
          200,
          { status: "ready", complete: true, results: [{ format: "lrc", syncType: "line", lyrics: "[00:01.00]Hello\n[00:02.00]World" }] },
          PROTOCOL,
        ),
    ]);
    // The LRC parser opens with the instrumental gap before the first line.
    expect((await searchLyrics(query, lrc, CONFIG, TIMING))?.lines?.map((line) => line.text)).toEqual(["", "Hello", "World"]);

    const plain = mockFetch([
      () =>
        response(
          200,
          { status: "ready", complete: true, results: [{ format: "text", syncType: "plain", lyrics: "Hello\nWorld" }] },
          PROTOCOL,
        ),
    ]);
    const result = await searchLyrics(query, plain, CONFIG, TIMING);
    expect(result?.plain).toBe("Hello\nWorld");
    expect(result?.lines).toBeUndefined();
  });

  test("a deployment without v2, a miss and a broken request all mean no lyrics", async () => {
    const noV2 = mockFetch([() => response(404, "no such route")]);
    expect(await searchLyrics(query, noV2, CONFIG, TIMING)).toBeNull();
    // A plain 404 is not a confirmed miss: the search is not widened.
    expect(noV2.calls).toHaveLength(1);

    const miss = mockFetch([
      () => response(404, { status: "not_found", complete: true }, PROTOCOL),
      () => response(404, { status: "not_found", complete: true }, PROTOCOL),
    ]);
    expect(await searchLyrics(query, miss, CONFIG, TIMING)).toBeNull();

    const failing = mockFetch([
      () => {
        throw new Error("network down");
      },
    ]);
    expect(await searchLyrics(query, failing, CONFIG, TIMING)).toBeNull();
  });

  test("without credentials there is no search at all", async () => {
    const fetch = mockFetch([() => response(200, { status: "ready", complete: true, results: [] }, PROTOCOL)]);
    expect(await searchLyrics(query, fetch, { baseUrl: "", hmacKey: "" })).toBeNull();
    // No build constants in tests: the registry's provider answers null too.
    expect(await lyprio(query, fetch)).toBeNull();
    expect(fetch.calls).toHaveLength(0);
  });
});
