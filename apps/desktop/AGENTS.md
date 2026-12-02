# apps/desktop/AGENTS.md

- Preloads are sandboxed Electron preloads: single-file, CommonJS, no relative imports. That is why `src/preload/settings.ts` repeats the channel names and `pear://settings` origin as literals instead of importing `@pear/sdk/protocol`.
- Adding or renaming a preload means three files change together: the `preload` input in `electron.vite.config.ts`, the `secureWebPreferences("../preload/<name>.cjs")` call in `src/main/windows.ts` (or `settings-window.ts`), and the preload source. The path string is resolved at runtime, so a mismatch only fails when the window opens.
- The standalone settings window must keep its bridge-only preload; importing the page runtime or the Preact settings app there re-adds the startup cost the split was made to avoid.
