// Host side: runs providers (no CORS, real User-Agent) and caches results.

import type { LyricResult, ProviderId, SearchQuery } from "../types.ts";
import { betterlyrics } from "./betterlyrics.ts";
import type { Fetch } from "./http.ts";
import { lyprio } from "./lyprio.ts";
import { kugou } from "./kugou.ts";
import { lrchub } from "./lrchub.ts";
import { lrclib } from "./lrclib.ts";
import { lrcred } from "./lrcred.ts";
import { megalobiz } from "./megalobiz.ts";
import { netease } from "./netease.ts";
import { paxsenix } from "./paxsenix.ts";
import { simpmusic } from "./simpmusic.ts";
import { ytmusic, type YtmusicOptions } from "./ytmusic.ts";

/** Settings and helpers some providers need. */
export interface ProviderOptions {
  ytmusic?: YtmusicOptions;
}

export type Provider = (query: SearchQuery, fetch: Fetch, options: ProviderOptions) => Promise<LyricResult | null>;

export const providers: Record<ProviderId, Provider> = {
  // Without the build-time credentials Lyprio answers null; the provider list
  // leaves it out then, so it is never searched (see types.ts).
  Lyprio: lyprio,
  LrcRed: lrcred,
  YTMusic: (query, fetch, options) => ytmusic(query, fetch, options.ytmusic),
  LRCLib: lrclib,
  Megalobiz: megalobiz,
  NetEase: netease,
  LRCHub: lrchub,
  SimpMusic: simpmusic,
  KuGou: kugou,
  BetterLyrics: betterlyrics,
  Paxsenix: paxsenix,
};

const CACHE_SIZE = 500;

/** LRU of finished searches; failures are not cached so they can be retried. */
export class SearchCache {
  #entries = new Map<string, Promise<LyricResult | null>>();

  get(provider: ProviderId, query: SearchQuery, run: () => Promise<LyricResult | null>) {
    // The title and artist are part of the key so a custom search misses the
    // previous result for the same video instead of answering with it.
    const key = `${provider}\n${query.videoId}\n${query.title}\n${query.artist}\n${query.inexact}`;
    const hit = this.#entries.get(key);
    if (hit) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit;
    }
    const pending = run();
    this.#entries.set(key, pending);
    pending.catch(() => this.#entries.delete(key));
    while (this.#entries.size > CACHE_SIZE) this.#entries.delete(this.#entries.keys().next().value!);
    return pending;
  }
}
