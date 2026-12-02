# packages/sdk/AGENTS.md

- The Preact settings model is implemented in `src/settings-model.ts`, not in `packages/ui`, so the page runtime can build it without pulling the settings UI into the page bundle. `packages/ui/src/model.ts` only re-exports it.
- Every new subpath needs both the source file and an entry in the `exports` map of `package.json`; consumers import `@pear/sdk/<name>` (the UI and page runtime rely on `@pear/sdk/settings-model` existing).
- This is the only package plugins and the page runtime may import from; app code is off-limits.
