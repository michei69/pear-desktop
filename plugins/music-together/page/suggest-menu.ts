// Extracts the song behind a YTM menu so a Listen Together guest can suggest it.

import type { Track } from "@pear/sdk";
import { trackInfo } from "../listen-together/mapping.ts";
import type { TrackInfo } from "../listen-together/protocol.ts";

/** The track id a song link points at, ignoring playlist and browse links. */
export function videoIdFromHref(href: string): string | undefined {
  try {
    const url = new URL(href, "https://example.invalid");
    if (url.pathname !== "/watch") return /^\/podcast\/([\w-]{11})$/.exec(url.pathname)?.[1];
    const id = url.searchParams.get("v");
    return id && /^[\w-]{11}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The song a menu belongs to: the row's own link first, then the menu's links. */
export function menuVideoId(listbox: Element, row: Element | null | undefined): string | undefined {
  for (const scope of [row, listbox]) {
    if (!scope) continue;
    for (const link of scope.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const id = videoIdFromHref(link.getAttribute("href") ?? "");
      if (id) return id;
    }
  }
  return undefined;
}

/** The playing track, as the room protocol describes it. */
export function trackFromPlayer(track: Track): TrackInfo {
  return trackInfo({
    videoId: track.videoId,
    title: track.title || track.videoId,
    artist: track.artist || "",
    durationSeconds: Number.isFinite(track.durationSeconds) ? track.durationSeconds : 0,
    ...(track.album ? { album: track.album } : {}),
    ...(track.artworkUrl ? { thumbnail: track.artworkUrl } : {}),
  });
}

/** A song row's display metadata, with the video id the menu links give. */
export function trackFromRow(row: Element | null | undefined, videoId: string): TrackInfo {
  const title = text(row, ".title, .song-title") || videoId;
  const artist = text(row, ".byline, .subtitle, .secondary-text, .long-byline") || "";
  const thumbnail = row?.querySelector("img")?.getAttribute("src") || undefined;
  return trackInfo({
    videoId,
    title,
    artist,
    durationSeconds: parseDuration(text(row, ".length, .duration, .time-info, .song-length")),
    ...(thumbnail ? { thumbnail } : {}),
  });
}

function text(row: Element | null | undefined, selector: string) {
  return row?.querySelector(selector)?.textContent?.trim() ?? "";
}

/** "3:45" or "1:02:03" as seconds; anything else is 0. */
function parseDuration(value: string) {
  if (!value) return 0;
  const parts = value.split(":").map((part) => Number(part.trim()));
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}
