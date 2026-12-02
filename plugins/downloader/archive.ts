// The downloaded songs of a folder by video id, as yt-dlp's --download-archive
// keeps them (both engines share the file), so renamed files and changed file
// names don't download again (host only).

import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { YTM_ORIGIN } from "@pear/sdk/util";

export const ARCHIVE_NAME = ".pear-downloaded.txt";
/** yt-dlp's extractor key for the site: the second-level domain of YTM's origin. */
const EXTRACTOR = new URL(YTM_ORIGIN).hostname.split(".").at(-2)!;

export const archivePath = (folder: string) => join(folder, ARCHIVE_NAME);

/** The ids in an archive file's text ("<extractor> <id>" per line). */
export function parseArchive(text: string): Set<string> {
  const ids = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const [extractor, id] = line.trim().split(/\s+/);
    if (extractor === EXTRACTOR && id) ids.add(id);
  }
  return ids;
}

export const archiveLine = (videoId: string) => `${EXTRACTOR} ${videoId}\n`;

export class Archive {
  readonly path: string;
  /**
   * Parsed once per engine job; `add` keeps it current. Another job writing the
   * same folder's archive would invalidate that, so the file's mtime and size
   * are checked (cheaply) before trusting the cache.
   */
  #ids: Set<string> | undefined;
  #version: string | undefined;

  constructor(folder: string) {
    this.path = archivePath(folder);
  }

  async has(videoId: string) {
    const version = await this.#fileVersion();
    if (!this.#ids || version !== this.#version) {
      this.#ids = parseArchive(await readFile(this.path, "utf8").catch(() => ""));
      this.#version = version;
    }
    return this.#ids.has(videoId);
  }

  async add(videoId: string) {
    await appendFile(this.path, archiveLine(videoId));
    this.#ids?.add(videoId);
    this.#version = await this.#fileVersion();
  }

  async #fileVersion() {
    try {
      const info = await stat(this.path);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return undefined;
    }
  }
}
