# Changes vs. upstream (`josesiqueira/zotero-watch-folder`)

This fork (`ouyangguangqi/zotero-watch-folder`) diverged from upstream at commit
`9d7e6bf` and is currently at **v3.1.1**. Upstream has had no functional changes
since the fork point (only automated "downloads badge count" chores).

This document summarizes every meaningful change, grouped so it's clear which
parts are **fork-only identity changes** (must NOT be contributed upstream) and
which are **portable features/fixes** (candidates for a pull request).

- Fork point: upstream `9d7e6bf`
- Fork commits since: **34** through `f25104e` (the v3.1.0 docs; the v3.1.1 release lands on top)
- License: GPL-3.0-only (unchanged — contributions are license-compatible)

---

## A. Fork-only identity / rebrand — **exclude from any upstream PR**

These make the fork an independent add-on so upstream can never auto-replace it.
They are specific to this fork and would be wrong to propose upstream (they'd
rename the project and point auto-updates at this fork).

| Area | Change |
|------|--------|
| Add-on id | `watch-folder@zotero-plugin.org` → `zotero-watch-folder@ouyangguangqi.github.io` |
| Name | "Zotero Watch Folder" → "Zotero Watch Folder (Fork)" |
| `update_url` | upstream URL → `raw.githubusercontent.com/ouyangguangqi/zotero-watch-folder/main/update.json` |
| `build/package.mjs` + `build/updateManifest.mjs` | `ADDON_ID` (now in `updateManifest.mjs`, whose stale-bundle guard also refuses a bundle carrying the upstream id), `GITHUB_USERNAME` default `ouyangguangqi` |
| `content/index.mjs` | `PreferencePanes.register` `pluginID` matches the new id |
| Versions | `manifest.json` / `package.json` bumped through 2.9.0 → **3.1.1**; `update.json` regenerated (merged per version since v3.1.1); version badges in `index.html` / `test-*.html` |

**Kept identical** so a user's config carries over: pref branch
`extensions.zotero.watchFolder.*` and the chrome/locale package name
`zotero-watch-folder`.

Commits: `80ff0d5` (rebrand/v3.0.0), the various `chore: bump version` / `docs: vX`
commits, `383837a` (v3.1.0 release), and the v3.1.1 release.

---

## B. Portable features & behavior changes — **candidates for a PR**

### B1. Multiple watch folders (the "folder-list" model)
Watch **N folders**, each mapped to its own target (a specific collection *or*
the whole library). Previously the plugin watched a single root.

- New registry `content/mappings.mjs`: `watchMappings` (JSON array of
  `{id, sourcePath, scopeMode, syncRootCollectionKey, syncRootLibraryID, mode, pdfStorageStrategy}`),
  `getActiveMappings` / `getMappingById` / `validateMapping` / `isMultiMappingActive` /
  `effectiveGlobalMode`, with a synthesized-legacy fallback so a 1-folder setup
  is just the list with N=1.
- `watchFolder._scan` → loops `getActiveMappings()` → `_scanMapping(ctx)`; every
  scope/tracking call is scoped by `ctx`. `trackingStore` records are keyed by a
  composite `mappingId\0localPath` (default `mappingId='legacy'`).
- **Sync mode + PDF storage are GLOBAL** ("same for all folders") via
  `effectiveGlobalMode()`.
- Migration `bootstrap._migrateToWatchMappings` (fail-closed) folds a legacy
  single-root install into `watchMappings[legacy]`; guarded on the durable
  `watchMappingsMulti` gate so removing all folders can't resurrect stale scalars.

Commits: `a5c5b25`, `986f257`, `d0d906c`, `0554e75`, `6061359`, `018ae0e`.

### B2. Two-way sync **Mode 2 — "Mirror without delete"** in the multi model
Collection renames/moves and item moves in Zotero mirror to the folder layout on
disk (and vice-versa); **deletions are warn-only** — nothing is ever removed.

- New `content/mappingRouter.mjs`: `mappingForCollection` / `mappingForItem`
  attribute each event to exactly one owning folder via a **nearest sync-root
  ancestor** rule (deterministic; no runtime ambiguity).
- The notifier observers (`collectionWatcher`, `folderEventDetector`,
  `itemMembershipHandler`, `itemAddHandler`) route each event to its owning
  mapping, skip unowned events, and stamp `mappingId` on every emitted action.
- `mirrorExecutor` resolves the owning mapping via `_ctxFor(payload.mappingId)`
  and threads `ctx` through `_watchRoot`/`_absPath`/`resolveSyncRoot`/`getScopeMode`/
  `collectionKeyToRelativePath`/`chooseCanonicalCollection`.
- **`effectiveGlobalMode()` is the single source of truth** and **clamps Mode 3
  → Mode 2** in the multi model, so no delete path can fire (Mode 3 / safe-delete
  in the multi model is deferred to a later release).
- Per-mapping baseline on activation; `validateMapping` rejects the two genuine
  target ties (a 2nd whole-library mapping, or two mappings on the exact same
  collection).

Commits: `280f4c2`, `f15c413`, `104b413`, `e1cae37`, `cd87518`.

### B3. Trashed / missing sync-target recovery
A trashed or deleted target collection now fails **closed** (pauses) with a
visible reason instead of silently erroring; `reconcile` surfaces
`SYNC_ROOT_TRASHED` / `STALE_TRACKING` findings and the prefs pane shows a
"Paused — target in Trash/missing" state.

Commit: `abee449`.

### B4. Incremental, mtime-cached folder scan
`fileScanner.scanTree()` reuses a per-folder directory cache: a directory whose
mtime is unchanged skips the `getChildren()` + per-file `stat()` walk, with a
periodic full sweep as a backstop for unreliable cloud mtimes. Returns the
complete file view every cycle (deletion detection stays correct). Idle scans go
from O(files) to ~O(dirs).

Commit: `f65311b`.

### B5. UI / onboarding
- Unified setup wizard: **folder → target → confirm** (target defaults to "a
  specific collection"; a "＋ Create" new-collection control is built in).
- Prefs General tab: a clear **watch-folder list** (folder → target, per-row
  Remove, paused chips), an Enable toggle in the status bar, a global sync-mode
  card, and a "Duplicate handling" toggle (Advanced).
- Maintenance tab shows recent **warnings inline** (category / message / location
  / time) instead of an alert popup.

Commits: `741a647`, `bf9622e`, `cc4f2ee`, `4b79f6e`, `62d1a71`, `fe06a43`.

---

## C. Bug fixes / hardening (portable)

- **Canonical-collection scope** (`245ac14`): `chooseCanonicalCollection` now
  threads the owning-mapping `ctx`, so an item's home collection is resolved
  against the owning folder's scope, not the global sync root. (Found by an
  adversarial review before shipping.)
- **Coordinator lifecycle** (`48d07f5`): adding/removing a watch folder now
  re-evaluates and restarts the mirror coordinator (was leaving Zotero→disk
  mirroring + item moves inactive).
- **Phantom-mapping resurrection** (`8116b9f`): removing every folder writes
  `watchMappings="[]"` which equals the default, so it's dropped from `prefs.js`
  on shutdown; the migration used to re-fold stale scalars into a phantom
  mapping on restart. Now guarded on the durable `watchMappingsMulti` gate.
- **v3.1.1 — Zotero 10 + data-safety fixes** (v3.1.1 release). Each fixes
  code that already existed at the fork point, so all are upstream candidates
  (the mirror-move and resolver changes need adapting: they also handle
  per-mapping records):
  - `canonicalPath.relativePathToCollection` calls `getByParent(parent.id)`.
    The old second argument (`libraryID`) is Zotero's `recursive` flag, so a
    same-named deeper collection could win: a PDF in `Research/Methods/` was
    filed into `Research › Archive › Methods`. On macOS/Windows a unique
    letter-case-only sibling match is now reused (two or more → nothing
    created), so no case-variant duplicate collection is made.
  - `isSpecialCollection` is an allowlist: any non-`C` `treeViewID` is
    virtual. The old `DUTPSFL` denylist missed Recently Read (`Y`), Retracted
    Items (`R`) and other tree rows (`HG` group header, `I<n>` fallback).
  - Mirror moves fail closed. `mirrorExecutor` runs a read-only pre-flight and
    refuses existing, tracked or inside-source destinations; a folder then
    moves with one atomic `nsIFile.renameTo` (never across drives: Gecko's
    cross-volume directory move skips files it can't copy, then deletes the
    source) and a file with one no-overwrite `IOUtils.move`. A case-only
    folder rename goes through a temporary name; an orphaned tracked claimant
    is re-pointed or dropped (tracking only). The copy+remove fallbacks and
    their rollback deletes are gone from `mirrorExecutor`, `watchFolder` and
    `suppressionResolver`. This fixes a confirmed data loss: a Mode 2 folder
    rename in Finder made the plugin's own echo delete the renamed folder.
  - `suppressionResolver` acts under each record's own watch folder
    (`mappingId`, not the legacy `sourcePath` scalar), moves folders with one
    `renameTo` (Move outside / restore), and refuses "Discard local edit" for
    a linked file or same-file copy (`IOUtils.copy(p, p)` truncates `p` to 0
    bytes); the prefs pane hides that choice for linked files.
  - `os_trash` is retired. Gecko 115/140 has no `nsIFile.moveToTrash`, and
    the old helper silently fell back to a permanent delete. A stored value
    is treated as `ask`, the resolver's TRASH actions keep the file, and the
    prefs card is replaced by a notice row.
  - Zotero 10 support (`strict_max_version` `10.*`). The bundle loads via
    `loadSubScriptWithOptions(…, {target, allowUnsafeURL: true})` (Zotero 11
    prep), and esbuild targets `firefox115`. The new
    `test/unit/prefsParity.test.mjs` pins `prefs.js` ≡ bootstrap defaults
    (Zotero auto-loads `prefs.js`).
  - Release tooling: `build/updateManifest.mjs` + `package.mjs` merge
    `update.json` (older entries kept) and refuse a stale/foreign `dist/`;
    the zip is deterministic, and a different hash for a version already
    listed needs `--replace`. `build/compat.mjs` (`npm run compat`) widens
    `strict_max_version` without re-zipping; a cap more than one major ahead
    needs `--force`, majors ≥ 1000 are rejected, and 3.1.0 is pinned at `9.*`
    (`MAX_VERSION_CEILINGS`). The add-on ids inside are section-A identity.

---

## D. Tests & docs

- New unit suites: `mappingRouter`, `fileScanner.scanTree`, plus additions to
  `mappings`, `mirrorExecutor`, `collectionWatcher`, `itemMembershipHandler`,
  `canonicalPath`, `reconcile`, `watchFolder`, `preferences`. Suite grew to
  **1044 tests / 30 files** at v3.1.0 and **1340 tests / 33 files** at v3.1.1
  (new: `mirrorMoveSafety`, `prefsParity`, `updateManifest`); upstream was
  ~965/28 at the fork point.
- `docs/mode2-mode3-design.md` — the Mode 2/3 design + safety plan.
- `CLAUDE.md` — updated dev/architecture notes.

---

## E. If contributing back to upstream

A clean PR would take **only sections B–D**, rebased onto `upstream/main`, with
**all of section A stripped** (add-on id, name, `update_url`, `GITHUB_USERNAME`,
version bumps, `update.json`, `index.html`/`test-*.html` badges). Because the
feature commits and the rebrand touch overlapping files (e.g. `content/index.mjs`
carries the rebranded `pluginID`), this requires curating a fresh feature-only
branch rather than merging `main` as-is. Given the size (a two-way-sync
architecture + multi-folder model), opening a proposal **issue first** is the
courteous path before a large PR.
