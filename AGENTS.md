# AGENTS.md

- Project docs are the source of truth: `docs/architecture.md` (processes, preloads, build), `docs/conventions.md` (style, i18n, tests, releases), `docs/index.md` (map). A change that invalidates a page updates it in the same commit.
- Translation regeneration rewrites every `src/i18n/resources/*.json`; `nub run i18n --prune` can delete tens of thousands of lines. Commit it separately from code so the real diff stays reviewable.
- Several long-lived branches of work plug into build config, not just imports (preloads, page bundles); a file can be unused by TypeScript yet required by the build. Check `apps/desktop/electron.vite.config.ts` when adding entry points.
