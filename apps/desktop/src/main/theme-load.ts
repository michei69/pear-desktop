// Reading theme folders from <userData>/themes: each is a directory with a
// theme.json manifest naming its CSS file(s) and optional script. The page can't
// read files, so the host reads and hashes them here.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseManifest, type PearTheme, type ThemeJs } from "@pear/sdk/themes";

export const MANIFEST_FILE = "theme.json";

/** Consent is pinned to this, so it must cover the exact code that runs. */
export const hashText = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");

/** Resolves `entry` strictly inside `folder`, rejecting `..` traversal, absolute paths, and escaping symlinks. */
function resolveThemeFile(folder: string, entry: string): string | null {
  if (!entry || isAbsolute(entry)) return null;
  const root = resolve(folder);
  const target = resolve(root, entry);
  const rel = relative(root, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  if (!existsSync(target)) return target;
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    const realRel = relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

// The folders are polled; a file missing on one pass is warned about once.
const warned = new Set<string>();

interface CachedFile {
  mtimeMs: number;
  size: number;
  contents: string | null;
}

// A watcher event re-reads the whole theme tree; unchanged files are served from
// here instead of hitting the disk again.
const fileCache = new Map<string, CachedFile>();
const hashCache = new Map<string, { key: string; hash: string }>();

const readIfExists = (path: string, warn = true): string | null => {
  try {
    const contents = readFileSync(path, "utf8");
    warned.delete(path);
    return contents;
  } catch {
    if (warn && !warned.has(path)) {
      warned.add(path);
      console.warn(`[themes] could not read ${path}, skipping`);
    }
    return null;
  }
};

const statOf = (path: string) => {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
};

/** `readIfExists`, cached by mtime and size. */
const readCached = (path: string, warn = true): string | null => {
  const stat = statOf(path);
  if (!stat) return readIfExists(path, warn);
  const hit = fileCache.get(path);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.contents;
  const contents = readIfExists(path, warn);
  fileCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, contents });
  return contents;
};

/** The script hash, cached while the file's mtime and size are unchanged. */
const hashCached = (path: string, source: string): string => {
  const stat = statOf(path);
  if (!stat) return hashText(source);
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = hashCache.get(path);
  if (hit?.key === key) return hit.hash;
  const hash = hashText(source);
  hashCache.set(path, { key, hash });
  return hash;
};

/** True when the theme's script may run: no script, or its hash is the consented one. */
export const isJsConsented = (theme: Pick<PearTheme, "id" | "js">, consent: Record<string, string>) =>
  !theme.js || consent[theme.id] === theme.js.hash;

/** Reads one theme folder; `id` is the folder name. */
export const readTheme = (id: string, folder: string): PearTheme | null => {
  // A folder without a manifest is just not a theme; only a declared file missing is worth a warning.
  const raw = readCached(join(folder, MANIFEST_FILE), false);
  if (raw === null) return null;

  const manifest = parseManifest(raw);
  if (!manifest) {
    console.warn(`[themes] invalid ${MANIFEST_FILE} in ${folder}, skipping`);
    return null;
  }

  const cssFiles = manifest.css === undefined ? [] : Array.isArray(manifest.css) ? manifest.css : [manifest.css];

  let js: ThemeJs | undefined;
  if (manifest.js) {
    const path = resolveThemeFile(folder, manifest.js);
    if (!path) {
      console.warn(`[themes] ${id}: js file "${manifest.js}" escapes theme folder, ignoring`);
    } else {
      const source = readCached(path);
      if (source === null) {
        console.warn(`[themes] ${id}: js file "${manifest.js}" is missing, theme has no script`);
      } else {
        js = { source, hash: hashCached(path, source) };
      }
    }
  }

  return {
    id,
    name: manifest.name ?? id,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    ...(manifest.author !== undefined ? { author: manifest.author } : {}),
    ...(manifest.palette !== undefined ? { palette: manifest.palette } : {}),
    ...(manifest.presets !== undefined ? { presets: manifest.presets } : {}),
    css: cssFiles
      .map((file) => {
        const path = resolveThemeFile(folder, file);
        if (!path) {
          console.warn(`[themes] ${id}: css file "${file}" escapes theme folder, skipping`);
          return null;
        }
        return readCached(path);
      })
      .filter((css): css is string => css !== null)
      .join("\n"),
    ...(js ? { js } : {}),
  };
};

/** Every valid theme folder directly inside `dir`, sorted by folder name. */
export const readThemesFrom = (dir: string): PearTheme[] => {
  if (!existsSync(dir)) return [];

  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => readTheme(entry.name, join(dir, entry.name)))
    .filter((theme): theme is PearTheme => theme !== null);
};
