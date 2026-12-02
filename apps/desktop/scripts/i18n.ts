// Keeps src/i18n/resources/en.json (the source Weblate translates from) in step
// with the English texts in the code:
//
//   - settings fields of every plugin and of the core (labels, descriptions,
//     placeholders, options, group headings),
//   - plugin names and descriptions not translated yet,
//   - the settings dialog's own texts (packages/ui/src/strings.ts),
//   - literal `t("key", "English")` calls in the sources.
//
// Existing keys are never changed (their English is Weblate's source text);
// new ones are appended. `--check` only reports missing keys (CI). `--prune`
// also removes keys no source references (dead plugin namespaces, old menu
// entries) from en.json and every translation.
//
//   nub run i18n            add missing keys to en.json
//   nub run i18n --check    exit 1 if any are missing
//   nub run i18n --prune    add missing, then drop stale keys everywhere

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pear from "@pear/vite-plugin";
import { type AnyPlugin, type ConfigShape, pluginActions } from "@pear/sdk";
import type { FieldTextKeys } from "@pear/sdk/core-config";
import { createServer } from "vite";
import { escapeNames } from "../../../scripts/escape-names.ts";

const desktop = resolve(import.meta.dirname, "..");
const repo = resolve(desktop, "../..");
const EN = join(repo, "src/i18n/resources/en.json");
const RESOURCES = join(repo, "src/i18n/resources");

const ELECTRON_STUB = pathToFileURL(join(import.meta.dirname, "electron-stub.js")).href;

await main();

async function main() {
  installElectronStub();
  const modules = await loadModules();
  // A plugin that failed to load would look namespace-dead; never prune then.
  if (process.argv.includes("--prune") && modules.failed.length > 0) {
    console.error(`i18n: plugins failed to load (${modules.failed.join(", ")}); refusing to prune`);
    process.exit(1);
  }
  const { wanted, keep, patterns } = wantedStrings(modules);
  const en = JSON.parse(readFileSync(EN, "utf8")) as Record<string, unknown>;
  const missing = [...wanted].filter(([key]) => lookup(en, key) === undefined);
  if (process.argv.includes("--check")) {
    for (const [key] of missing) console.error(`i18n: en.json is missing "${key}"`);
    if (missing.length > 0) {
      console.error(`i18n: ${missing.length} missing; run \`nub run i18n\``);
      process.exit(1);
    }
    console.log("i18n: en.json is up to date");
    return;
  }
  for (const [key, english] of missing) insert(en, key, english);
  const prune = process.argv.includes("--prune");
  const removed = prune ? pruneResources(en, keep, patterns) : 0;
  // JSON.stringify writes the app name plainly; keep it escaped like the rest of the repo.
  writeFileSync(EN, escapeNames(`${JSON.stringify(en, null, 2)}\n`));
  console.log(`i18n: added ${missing.length} key(s) to en.json${prune ? `, removed ${removed} stale key(s)` : ""}`);
}

/**
 * Host plugins import electron, which only exists inside Electron. Packages in
 * node_modules (e.g. do-not-track's) are loaded by Node directly, not by Vite,
 * so the stub is installed as a Node resolve hook.
 */
function installElectronStub() {
  const stub = { url: ELECTRON_STUB, format: "module", shortCircuit: true } as const;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "electron") return stub;
      const resolved = next(specifier, context);
      // Vite imports externals by their resolved path.
      return /\/node_modules\/electron\/index\.js$/.test(resolved.url) ? stub : resolved;
    },
  });
}

type Modules = Awaited<ReturnType<typeof loadModules>>;

async function loadModules() {
  const server = await createServer({
    root: desktop,
    configFile: false,
    logLevel: "error",
    plugins: pear({ pluginsDir: join(repo, "plugins") }),
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { loadPlugins } = (await server.ssrLoadModule("virtual:pear/host-plugins")) as {
      loadPlugins(): Promise<{ plugins: AnyPlugin[]; failed: string[] }>;
    };
    const { plugins, failed } = await loadPlugins();
    validatePluginGraph(plugins);
    const { CORE_FIELD_KEYS, CORE_SECTIONS } = (await server.ssrLoadModule("@pear/sdk/core-config")) as {
      CORE_FIELD_KEYS: Readonly<Record<string, FieldTextKeys>>;
      CORE_SECTIONS: Record<string, ConfigShape>;
    };
    const { UI_STRINGS, PLUGIN_FIELD_KEYS } = (await server.ssrLoadModule(join(repo, "packages/ui/src/strings.ts"))) as {
      UI_STRINGS: Record<string, string>;
      PLUGIN_FIELD_KEYS: Readonly<Record<string, Readonly<Record<string, FieldTextKeys>>>>;
    };
    const i18n = (await server.ssrLoadModule("@pear/sdk/i18n")) as typeof import("@pear/sdk/i18n");
    return { plugins, failed, CORE_FIELD_KEYS, CORE_SECTIONS, UI_STRINGS, PLUGIN_FIELD_KEYS, i18n };
  } finally {
    await server.close();
  }
}

/** A typo in a conflict or dependency id would silently disable the mechanism. */
function validatePluginGraph(plugins: readonly AnyPlugin[]) {
  const ids = new Set(plugins.map((plugin) => plugin.id));
  const problems: string[] = [];
  for (const plugin of plugins) {
    for (const conflict of plugin.conflicts ?? []) {
      if (!ids.has(conflict.id)) problems.push(`${plugin.id}: conflict "${conflict.id}" is not a plugin id`);
    }
    for (const need of plugin.needs ?? []) {
      if (!ids.has(need)) problems.push(`${plugin.id}: needs "${need}", which is not a plugin id`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`plugins: ${problem}`);
    process.exit(1);
  }
}

/** Every key the code has an English text for, with that text; plus keys only referenced through field-text tables or template calls. */
function wantedStrings({ plugins, CORE_FIELD_KEYS, CORE_SECTIONS, UI_STRINGS, PLUGIN_FIELD_KEYS, i18n }: Modules) {
  const wanted = new Map<string, string>();
  for (const plugin of plugins) {
    wanted.set(`plugins.${plugin.id}.name`, plugin.name);
    if (plugin.description) wanted.set(`plugins.${plugin.id}.description`, plugin.description);
    fieldStrings(plugin.id, plugin.config ?? {}, i18n, wanted);
    for (const [name, action] of pluginActions(plugin)) {
      wanted.set(`plugins.${plugin.id}.actions.${name}.label`, action.label);
      if (action.description) wanted.set(`plugins.${plugin.id}.actions.${name}.description`, action.description);
    }
  }
  for (const shape of Object.values(CORE_SECTIONS)) fieldStrings("core", shape, i18n, wanted, CORE_FIELD_KEYS);
  for (const [key, english] of Object.entries(UI_STRINGS)) wanted.set(key, english);
  sourceStrings(wanted);

  // A key can be referenced without a literal `t("key", "English")` call: the
  // fallback may be a variable, the field-text tables map fields to existing
  // menu/UI keys, and some calls build the key from a template. Keep all of
  // those too, or pruning would delete live strings.
  const keep = new Set(wanted.keys());
  referencedStrings(keep);
  literalKeyStrings(keep);
  addFieldTextKeys(keep, CORE_FIELD_KEYS);
  addPluginFieldTextKeys(keep, PLUGIN_FIELD_KEYS);
  return { wanted, keep, patterns: templatePatterns(plugins.map((plugin) => plugin.id)) };
}

function addFieldTextKeys(out: Set<string>, table: Readonly<Record<string, FieldTextKeys>>) {
  for (const keys of Object.values(table)) {
    if (keys.label) out.add(keys.label);
    if (keys.description) out.add(keys.description);
    if (keys.placeholder) out.add(keys.placeholder);
    for (const key of Object.values(keys.options ?? {})) out.add(key);
    for (const key of Object.values(keys.vars ?? {})) out.add(key);
  }
}

/** The plugin-specific field table is nested one level deeper (plugin id -> field -> keys). */
function addPluginFieldTextKeys(out: Set<string>, table: Readonly<Record<string, Readonly<Record<string, FieldTextKeys>>>>) {
  for (const fields of Object.values(table)) addFieldTextKeys(out, fields);
}

/**
 * A shape's field texts. Core fields already translated under their own keys
 * keep those at runtime, so the generated `settings-ui.core.*` twins are
 * skipped (`CORE_FIELD_KEYS` overrides them part by part: label, description…).
 */
function fieldStrings(
  owner: string,
  shape: ConfigShape,
  i18n: typeof import("@pear/sdk/i18n"),
  out: Map<string, string>,
  overrides: Readonly<Record<string, FieldTextKeys>> = {},
) {
  for (const [name, field] of Object.entries(shape)) {
    const key = i18n.fieldKey(owner, name);
    const keys = overrides[name];
    if (!keys?.label) out.set(`${key}.label`, field.label);
    if (field.description && !keys?.description) out.set(`${key}.description`, field.description);
    if ("placeholder" in field && field.placeholder && !keys?.placeholder) out.set(`${key}.placeholder`, field.placeholder);
    if (field.group) out.set(i18n.groupKey(field.group), field.group);
    // Language names are written in their own language; nothing to translate.
    if ("options" in field && !(owner === "core" && name === "language")) {
      for (const option of field.options) if (!keys?.options?.[option.value]) out.set(`${key}.options.${option.value}`, option.label);
    }
  }
}

/** Literal `t("key", "English"…)` calls (plugins use `ctx.t`). */
function sourceStrings(out: Map<string, string>) {
  const call = /\bt\(\s*"([\w.-]+)"\s*,\s*"((?:[^"\\]|\\.)*)"/g;
  walkSources((text) => {
    for (const [, key, english] of text.matchAll(call)) out.set(key!, JSON.parse(`"${english}"`));
  });
}

/** Every literal first argument of a `t(...)` call, whatever its fallback is. */
function referencedStrings(out: Set<string>) {
  const call = /\bt\(\s*"([\w.-]+)"/g;
  walkSources((text) => {
    for (const [, key] of text.matchAll(call)) out.add(key!);
  });
}

/** Any dotted string literal (keys chosen by a ternary, passed through a variable, etc.). */
function literalKeyStrings(out: Set<string>) {
  const literal = /["'`]([\w.-]+\.[\w.-]+)["'`]/g;
  walkSources((text) => {
    for (const [, key] of text.matchAll(literal)) out.add(key!);
  });
}

/**
 * Keys built from a template (e.g. ``t(`plugins.x.${value}`, …)``), as patterns
 * to keep. Two shapes need care:
 *
 * - A template that interpolates the plugin id (`plugins.${id}.name`) is scoped
 *   to the plugins that actually load. A generic `[^.]+` there keeps every
 *   retired plugin's namespace alive for good, which is exactly what pruning
 *   exists to remove.
 * - A template whose first segment is the interpolation (`t(`${key}.label`)`,
 *   the key being composed elsewhere) cannot describe the dotted key it is
 *   aiming at; keeping `x.label`-shaped keys instead only over-keeps.
 */
function templatePatterns(pluginIds: readonly string[]): RegExp[] {
  const call = /\bt\(\s*`([^`]*)`/g;
  const patterns: RegExp[] = [];
  const ids = pluginIds.map(escapeRegExp);
  const anyPluginId = ids.length > 0 ? `(?:${ids.join("|")})` : undefined;
  walkSources((text) => {
    for (const [, raw] of text.matchAll(call)) {
      if (!raw || raw.startsWith("${") || !raw.includes("${")) continue;
      const parts = raw.split(/\$\{[^}]*\}/).map(escapeRegExp);
      if (parts.length < 2) continue;
      const scoped = raw.startsWith("plugins.${");
      if (scoped && !anyPluginId) continue;
      let pattern = parts[0]!;
      for (let index = 1; index < parts.length; index++) {
        pattern += (scoped && index === 1 ? anyPluginId! : "[^.]+") + parts[index]!;
      }
      patterns.push(new RegExp(`^${pattern}$`));
    }
  });
  return patterns;
}

function walkSources(visit: (text: string) => void) {
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "out" || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.ts$/.test(entry)) visit(readFileSync(path, "utf8"));
    }
  };
  for (const dir of ["plugins", "apps/desktop/src", "packages"]) walk(join(repo, dir));
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes every leaf key no source references; returns how many went. */
function pruneResources(en: Record<string, unknown>, keep: ReadonlySet<string>, patterns: readonly RegExp[]) {
  let removed = pruneTree(en, "", keep, patterns);
  for (const name of readdirSync(RESOURCES)) {
    if (name === "en.json" || !name.endsWith(".json")) continue;
    const path = join(RESOURCES, name);
    const tree = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    removed += pruneTree(tree, "", keep, patterns);
    writeFileSync(path, escapeNames(`${JSON.stringify(tree, null, 2)}\n`));
  }
  return removed;
}

function pruneTree(node: Record<string, unknown>, prefix: string, keep: ReadonlySet<string>, patterns: readonly RegExp[]): number {
  let removed = 0;
  for (const [key, value] of Object.entries(node)) {
    // Language display metadata is not a translatable string.
    if (!prefix && key === "language") continue;
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      if (keep.has(full) || patterns.some((pattern) => pattern.test(full))) continue;
      delete node[key];
      removed += 1;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      removed += pruneTree(value as Record<string, unknown>, full, keep, patterns);
      if (Object.keys(value).length === 0) delete node[key];
    }
  }
  return removed;
}

function lookup(tree: Record<string, unknown>, key: string): unknown {
  return key
    .split(".")
    .reduce<unknown>(
      (node, part) => (typeof node === "object" && node !== null ? (node as Record<string, unknown>)[part] : undefined),
      tree,
    );
}

function insert(tree: Record<string, unknown>, key: string, value: string) {
  const parts = key.split(".");
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (typeof next === "string") throw new Error(`en.json: "${key}" would replace the string at "${part}"`);
    node = (node[part] ??= {}) as Record<string, unknown>;
  }
  node[parts.at(-1)!] = value;
}
