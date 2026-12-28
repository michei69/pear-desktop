import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import pear from "@pear/vite-plugin";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";

/**
 * fflate's ESM entry declares a top-level `require`; electron-vite's ESM shim
 * injects its own `const require` into every chunk that calls it, which is a
 * duplicate binding in a lazily-split chunk. Rename fflate's local binding.
 */
function fflateRequireShim(): Plugin {
  return {
    name: "pear:fflate-require",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("fflate/esm/index.mjs")) return;
      const patched = code
        .replace("var require = createRequire('/');", "var nodeRequire = createRequire('/');")
        .replace("(_a = require('worker_threads')", "(_a = nodeRequire('worker_threads')");
      if (patched === code) {
        this.warn("fflate's require binding changed; the ESM shim may collide again");
        return;
      }
      return { code: patched, map: null };
    },
  };
}

/** The commit an unbaked build came from; empty outside a git checkout. */
function gitCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

// Baked into the main bundle for the About window and the update checks. CI sets
// both; local builds get the dev channel and the current commit.
const buildInfo = {
  __PEAR_CHANNEL__: JSON.stringify(process.env.PEAR_CHANNEL?.trim() || "dev"),
  __PEAR_COMMIT__: JSON.stringify((process.env.PEAR_COMMIT?.trim() || gitCommit()).slice(0, 7)),
};

// Lyprio's credentials are CI secrets, never committed: the build bakes them in
// from the environment, and a build without them leaves the provider disabled.
// (Only the main bundle hosts providers; the page side gets just the flag.)
const lyprioInfo = {
  __LYPRIO_ENABLED__: JSON.stringify(Boolean(process.env.LYPRIO_BASE_URL?.trim() && process.env.LYPRIO_HMAC_KEY?.trim())),
  __LYPRIO_BASE_URL__: JSON.stringify(process.env.LYPRIO_BASE_URL?.trim() ?? ""),
  __LYPRIO_HMAC_KEY__: JSON.stringify(process.env.LYPRIO_HMAC_KEY?.trim() ?? ""),
};

const pearOptions = {
  pluginsDir: resolve(import.meta.dirname, "../../plugins"),
  ...(process.env.PEAR_ONLY_PLUGINS ? { only: process.env.PEAR_ONLY_PLUGINS.split(",") } : {}),
};

export default defineConfig(({ mode }) => {
  // Packaged builds ship minified code without source maps; development keeps
  // inline maps so main-process stack traces point at the sources (the dev
  // scripts also pass NODE_OPTIONS=--enable-source-maps).
  const isDev = mode === "development";
  const sourcemap = isDev ? "inline" : process.env.STROBE_SOURCEMAP === "hidden" ? "hidden" : false;

  return {
    main: {
      plugins: [fflateRequireShim(), pear(pearOptions)],
      define: { ...buildInfo, ...lyprioInfo },
      // Translation files are dynamic imports; only the `default` export is used.
      json: { namedExports: false },
      build: {
        minify: isDev ? false : "oxc",
        sourcemap,
        rolldownOptions: {
          // Windows-only optional native module; imported dynamically at runtime.
          external: ["@michei69/node-smtc"],
          // Vite's ES-lib default leaves codegen (whitespace/comments) on even when
          // minifying; packaged main bundles are fully minified here. Dev keeps
          // readable output (and the minifier off, which also avoids a duplicate
          // binding it produced in shared lazily-imported chunks).
          output: { minify: !isDev },
        },
      },
    },
    preload: {
      plugins: [pear(pearOptions)],
      build: {
        minify: !isDev,
        sourcemap,
        rollupOptions: {
          // The settings window gets a bridge-only preload: it does not need the
          // page runtime's large embedded string.
          input: {
            index: resolve(import.meta.dirname, "src/preload/index.ts"),
            settings: resolve(import.meta.dirname, "src/preload/settings.ts"),
          },
          // Sandboxed preloads must be CommonJS.
          output: { format: "cjs", entryFileNames: "[name].cjs" },
        },
      },
    },
  };
});
