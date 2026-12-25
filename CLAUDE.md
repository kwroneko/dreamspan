# CLAUDE.md: Dreamspan

## What this is

An agentic roleplay harness and web app to replace SillyTavern. Read `README.md`, then `spec/OVERVIEW.md` and `spec/DESIGN.md`, before proposing designs.

## Design docs

- `spec/*.md` holds proposals and design records. They are tracked and committed.
- Once code exists, `ARCHITECTURE.md` will document only what is implemented. A spec's content moves there in the same commit as the code that implements it. Implemented specs are marked obsolete in their status header, never deleted. Only the maintainer deletes specs.
- `spec/DESIGN.md` marks each item **Decided** (the owner stated or confirmed it), **Proposed** (suggested, not yet confirmed) or **Open**. Never promote a Proposed item to Decided without the owner's confirmation.

## Generating a swipe

- **Every swipe** uses the latest generation settings. Message history stops before the target in the branch’s display order. A fresh swipe excludes effects produced by the version it replaces.
- **Last message** uses all current user changes on the branch. Enable an always-on note after that reply and swipe it. The new request must include the note.
- **Earlier messages** have an open design question about story state, including later edits to notes, cast and scene maps. The implementation currently includes later user edits. Keep that behavior pending a decision. See `spec/DESIGN.md` §§3.1 and 3.4 and `packages/server/test/stateMarksRequests.test.ts`.

## Code conventions

- Read `ARCHITECTURE.md` before changing code. It documents what's implemented.
- **Effect 4.x only.** Agents tend to write Effect 3 APIs. Work from `node_modules/effect/AGENTS.md`, `node_modules/effect/ai-docs/` and the module sources, not from memory or web search.
- **SQLite never runs on the main thread.** Add storage operations to `packages/server/src/db/ops.ts` and implement them in the writer or reader worker. A write operation is one synchronous transaction with no non-database work inside.
- **Client styling uses semantic tokens only** (the default Tailwind palette is removed). Feature code imports UI from `packages/client/src/ui/`, never from Base UI directly.
- Pin dependencies to exact versions, and only to releases at least 5 days old.
- **Targeted tests only (HARD RULE):** **NEVER** run the full test suite (`npm test`, `npm run check`, `npm run test:slow`) unless explicitly requested, after very major changes or milestones, or during a release. Always run targeted tests for the changed files/features only, and keep a **5-minute wall-clock cap** on running tests whenever the user is waiting for a change. `npm run build` builds the client and the database worker bundles.
- **Always ship cleanly (HARD RULE):** Always commit changes before finishing — **NEVER** terminate leaving the repository dirty. Nothing is considered finished until it is committed, pushed, and deployed to production.

## Privacy

Never read the owner's chat logs or character card definitions: not in the SillyTavern data directory, not in any local data directories, nowhere. Use synthetic fixtures for tests, and the public ST source for format details.
