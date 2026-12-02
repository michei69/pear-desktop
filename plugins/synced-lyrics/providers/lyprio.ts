// Lyprio: an aggregating lyrics search (Apple Music offline, AMLL, NetEase and
// more) behind a signed v2 polling protocol, after Metrolist's
// LyprioLyricsProvider. The base URL and the HMAC key are baked into the main
// bundle at build time (CI); this repository never carries them, and without
// them the provider is not part of the list at all (see types.ts).

import { createHmac } from "node:crypto";
import { parseLrc } from "../lrc.ts";
import type { LyricLine, LyricResult, LyricWord, SearchQuery } from "../types.ts";
import { parseJson, type Fetch } from "./http.ts";
import { splitArtists, textOf } from "./shared.ts";

const SEARCH_PATH = "/v2/lyrics/search";
const REQUEST_TIMEOUT_MS = 25_000;
const POLL_BUDGET_MS = 20_000;
const POLL_INTERVAL_MS = 2_000;
const POLL_JITTER_MS = 1_000;
const SYNC_RANK: Record<string, number> = { word: 2, line: 1, plain: 0 };

declare const __LYPRIO_BASE_URL__: string;
declare const __LYPRIO_HMAC_KEY__: string;

/** What CI bakes into the main bundle; both empty in a build without the credentials. */
export interface LyprioConfig {
  baseUrl: string;
  hmacKey: string;
}

/** The credentials of this build (empty unless the main build was given them). */
export const lyprioConfig: LyprioConfig = {
  baseUrl: typeof __LYPRIO_BASE_URL__ === "string" ? __LYPRIO_BASE_URL__ : "",
  hmacKey: typeof __LYPRIO_HMAC_KEY__ === "string" ? __LYPRIO_HMAC_KEY__ : "",
};

/** Timing knobs, overridable for tests only. */
export interface LyprioTiming {
  pollBudgetMs?: number;
  pollIntervalMs?: number;
  pollJitterMs?: number;
}

interface LyprioMlxLine {
  startMs?: unknown;
  endMs?: unknown;
  text?: unknown;
  agent?: unknown;
  words?: unknown;
  backgroundWords?: unknown;
}

interface LyprioMlx {
  syncType?: unknown;
  song?: { title?: unknown; artist?: unknown; durationMs?: unknown };
  agents?: unknown;
  lines?: unknown;
}

interface LyprioResultEntry {
  subprovider?: unknown;
  format?: unknown;
  syncType?: unknown;
  synced?: unknown;
  lyrics?: unknown;
}

interface LyprioResponse {
  status?: unknown;
  complete?: unknown;
  retryAfterMs?: unknown;
  results?: unknown;
}

interface SearchOutcome {
  results: LyprioResultEntry[];
  /** A complete, empty answer: widening the search is the only thing left to try. */
  confirmedMiss: boolean;
}

const ms = (value: unknown, fallback = 0) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;

const sleep = (msToWait: number) => new Promise<void>((resolve) => setTimeout(resolve, msToWait));

/** X-Lyprio-Signature = hex(hmac_sha256(base64-decoded key, timestamp + "
" + body)). */
function sign(hmacKey: string, body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(hmacKey, "base64")).update(`${timestamp}\n${body}`).digest("hex");
  return {
    "Content-Type": "application/json",
    "X-Lyprio-Protocol": "2",
    "X-Lyprio-Timestamp": timestamp,
    "X-Lyprio-Signature": signature,
  };
}

function searchBody(query: SearchQuery, allSources: boolean) {
  return JSON.stringify({
    title: query.title,
    artist: query.artist,
    ...(query.album ? { album: query.album } : {}),
    ...(query.durationSeconds > 0 ? { duration: Math.round(query.durationSeconds) } : {}),
    videoId: query.videoId,
    allSources,
  });
}

async function post(fetch: Fetch, config: LyprioConfig, body: string) {
  return fetch(`${config.baseUrl}${SEARCH_PATH}`, {
    method: "POST",
    headers: sign(config.hmacKey, body),
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function retryAfter(response: Response, payload: LyprioResponse) {
  const header = Number(response.headers.get("retry-after"));
  return Math.max(ms(payload.retryAfterMs), Number.isFinite(header) ? header * 1000 : 0);
}

/**
 * One v2 search, polled until the server says it is complete (or the poll
 * budget runs out, in which case any partial results are returned). A 404/405
 * without the protocol header is a deployment without v2: nothing to read.
 */
async function searchOnce(fetch: Fetch, config: LyprioConfig, body: string, timing: LyprioTiming): Promise<SearchOutcome> {
  const budget = timing.pollBudgetMs ?? POLL_BUDGET_MS;
  const interval = timing.pollIntervalMs ?? POLL_INTERVAL_MS;
  const jitter = timing.pollJitterMs ?? POLL_JITTER_MS;
  const deadline = Date.now() + budget;
  let results: LyprioResultEntry[] = [];
  let confirmedMiss = false;

  for (;;) {
    let response: Response;
    try {
      response = await post(fetch, config, body);
    } catch {
      // A blocked, slow or broken request means "no lyrics", never an error.
      return { results, confirmedMiss };
    }
    if ((response.status === 404 || response.status === 405) && !response.headers.get("x-lyprio-protocol")) {
      return { results, confirmedMiss };
    }
    const payload = (await response.json().catch(() => null)) as LyprioResponse | null;
    if (!payload) return { results, confirmedMiss };
    const entries = Array.isArray(payload.results) ? (payload.results as LyprioResultEntry[]) : [];
    if (entries.length) results = entries;
    confirmedMiss = textOf(payload.status) === "not_found" && payload.complete === true;
    // A ready answer may be partial; only complete:true settles it.
    if (payload.complete === true) return { results, confirmedMiss };
    const wait = Math.max(interval, retryAfter(response, payload)) + Math.floor(Math.random() * jitter);
    if (Date.now() + wait >= deadline) return { results, confirmedMiss };
    await sleep(wait);
  }
}

/** MLX words: raw text plus timing, trailing whitespace and all (joining them reads the line). */
function wordsOf(value: unknown): LyricWord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((word) => {
    // Not textOf: the word's trailing space is what keeps the line readable.
    const text = (word as { text?: unknown })?.text;
    if (typeof text !== "string" || !text.trim()) return [];
    return [{ text, startMs: ms((word as { startMs?: unknown }).startMs), endMs: ms((word as { endMs?: unknown }).endMs) }];
  });
}

/** Duet sides from the MLX agents: two or more people alternate, "other" takes the right. */
function assignDuetSides(lines: LyricLine[], agents: unknown, lineAgents: (string | undefined)[]) {
  const types = new Map<string, string>();
  if (agents && typeof agents === "object" && !Array.isArray(agents)) {
    for (const [id, info] of Object.entries(agents as Record<string, unknown>)) {
      const type = textOf((info as { type?: unknown })?.type);
      if (type) types.set(id, type);
    }
  }
  const people = [...new Set(lineAgents.filter((id): id is string => typeof id === "string" && types.get(id) !== "group"))];
  if (people.length < 2) return;
  const sides = new Map<string, "start" | "end">();
  for (const id of people) if (types.get(id) === "other") sides.set(id, "end");
  let next: "start" | "end" = "start";
  for (const id of people) {
    if (sides.has(id)) continue;
    sides.set(id, next);
    next = next === "start" ? "end" : "start";
  }
  lines.forEach((line, index) => {
    const side = lineAgents[index] ? sides.get(lineAgents[index]!) : undefined;
    if (side) line.alignment = side;
  });
}

const normalized = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Whether the MLX song is by the queried artist (an aggregator can serve lookalikes). */
function artistMatches(songArtist: string, queryArtist: string) {
  const song = splitArtists(songArtist).map(normalized).filter(Boolean);
  const wanted = splitArtists(queryArtist).map(normalized).filter(Boolean);
  if (!song.length || !wanted.length) return true;
  return song.some((a) => wanted.some((b) => a.includes(b) || b.includes(a)));
}

/** One MLX document as a result; null when it is another song or has no lines. */
function mlxToResult(mlx: LyprioMlx, entry: LyprioResultEntry, query: SearchQuery): { result: LyricResult; rank: number } | null {
  const song = (mlx.song ?? {}) as NonNullable<LyprioMlx["song"]>;
  if (!artistMatches(textOf(song.artist), query.artist)) return null;
  const syncType = textOf(mlx.syncType) || textOf(entry.syncType);
  const artists = splitArtists(textOf(song.artist) || query.artist);

  const rawLines = Array.isArray(mlx.lines) ? (mlx.lines as LyprioMlxLine[]) : [];
  const lineAgents: (string | undefined)[] = [];
  const lines: LyricLine[] = rawLines.flatMap((line) => {
    const words = wordsOf(line.words);
    const background = wordsOf(line.backgroundWords);
    const text = (words.length ? words.map((word) => word.text).join("") : textOf(line.text)).trim();
    if (!text) return [];
    lineAgents.push(typeof line.agent === "string" ? line.agent : undefined);
    const startMs = ms(line.startMs);
    return [
      {
        startMs,
        endMs: Math.max(startMs, ms(line.endMs, startMs)),
        text,
        ...(words.length ? { words } : {}),
        ...(background.length ? { background } : {}),
      },
    ];
  });
  if (!lines.length) return null;

  // A plain document is a text block; translatedText stays unread because MLX
  // does not say which language it is in.
  if (syncType === "plain") {
    return {
      result: { title: textOf(song.title) || query.title, artists, plain: lines.map((line) => line.text).join("\n") },
      rank: SYNC_RANK.plain!,
    };
  }
  assignDuetSides(lines, mlx.agents, lineAgents);
  return {
    result: { title: textOf(song.title) || query.title, artists, lines },
    rank: SYNC_RANK[syncType] ?? SYNC_RANK.line!,
  };
}

/** One result entry, whatever format it came in; null when it is unusable. */
function entryToResult(entry: LyprioResultEntry, query: SearchQuery): { result: LyricResult; rank: number } | null {
  const lyrics = typeof entry.lyrics === "string" ? entry.lyrics : "";
  if (!lyrics.trim()) return null;
  if (textOf(entry.format) === "mlx" || lyrics.startsWith("{")) {
    const mlx = parseJson<LyprioMlx>(lyrics);
    return mlx ? mlxToResult(mlx, entry, query) : null;
  }
  // Anything else is LRC when it carries timestamps, a plain block otherwise.
  const lines = parseLrc(lyrics);
  const rank = lines.length ? (SYNC_RANK[textOf(entry.syncType)] ?? SYNC_RANK.line!) : SYNC_RANK.plain!;
  return {
    result: {
      title: query.title,
      artists: splitArtists(query.artist),
      ...(lines.length ? { lines } : { plain: lyrics.trim() }),
    },
    rank,
  };
}

/**
 * Lyprio: signed v2 search with polling, widened once with all sources on a
 * confirmed miss. The best-timed usable result wins.
 */
export async function searchLyrics(
  query: SearchQuery,
  fetch: Fetch,
  config: LyprioConfig,
  timing: LyprioTiming = {},
): Promise<LyricResult | null> {
  if (!config.baseUrl || !config.hmacKey) return null;

  const first = await searchOnce(fetch, config, searchBody(query, false), timing);
  let results = first.results;
  if (!results.length && first.confirmedMiss) {
    results = (await searchOnce(fetch, config, searchBody(query, true), timing)).results;
  }

  let best: { result: LyricResult; rank: number } | null = null;
  for (const entry of results) {
    const converted = entryToResult(entry, query);
    if (converted && (!best || converted.rank > best.rank)) best = converted;
  }
  return best?.result ?? null;
}

/** The provider the registry runs: this build's credentials, empty ones answer null. */
export const lyprio = (query: SearchQuery, fetch: Fetch) => searchLyrics(query, fetch, lyprioConfig);
