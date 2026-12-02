/**
 * Mirror Executor — v2.1 Phase A4 + A5.
 *
 * Single bottleneck for every FS + Zotero mutation in Mode 2 / Mode 3.
 * The v1 Phase-2 code spread IO calls across collectionSync.mjs,
 * collectionWatcher.mjs, folderWatcher.mjs, etc., each protected by a
 * global `_isSyncing` flag that could deadlock if any exception escaped
 * before the matching release. v2.1 funnels through this module so:
 *
 *   1. Every disk move goes through one fail-closed path: a read-only
 *      pre-flight (`_preflightMove`) then a single non-copying move
 *      (`_moveNoOverwrite`: one atomic `nsIFile.renameTo` for a folder,
 *      `IOUtils.move` with `noOverwrite` for a file) — no copy fallback, no
 *      cleanup deletes
 *   2. Conflict-gate (A5) is consistently applied (`canSafelyMove`)
 *   3. Per-operation locks replace v1's coarse global flag (`_withLock`)
 *
 * Action types and what each does:
 *
 *   createFolder            — mkdir under watch root; insert CollectionRecord
 *   moveFolder              — rename/move local dir; rewrite child file paths
 *                             (refused, no IO, if the destination exists or
 *                             is tracked — an orphaned claimant is cleaned up
 *                             first; a letter-case-only rename goes through a
 *                             temporary name; a move that would cross drives
 *                             leaves the folder in place)
 *   zoteroCollectionDeleted — Zotero collection gone → Mode 3 trashes the LOCAL
 *                             folder (per-child local-hash gate); Mode 2 warns.
 *                             `deleteFolder` is a back-compat alias for this.
 *   localFolderDeleted      — local folder gone → Mode 3 propagates to Zotero:
 *                             bulk-safe-delete the contained attachments (each
 *                             cleared by the Zotero-side freshness gate) then
 *                             trashes the Zotero collection; Mode 2 warns.
 *   moveItem                — gated by conflict-gate; move single file (refused,
 *                             no IO, if the destination exists or is tracked)
 *   addItemMembership       — tracking-only (collectionMembershipKeys union)
 *   removeItemMembership    — tracking-only (collectionMembershipKeys minus)
 *
 * The executor does NOT read the `mode` preference itself. The coordinator
 * decides which actions to emit per-mode; the executor is a pure handler.
 *
 * @module mirrorExecutor
 */

import { getPref, getFileHash } from './utils.mjs';
import { createFileRecord, createCollectionRecord, STATE } from './trackingStore.mjs';
import { report as reportWarning, WARNING_CATEGORY } from './warningSink.mjs';
import { collectionKeyToRelativePath, collectionKeyToDiskRelativePath, resolveSyncRoot, getScopeMode } from './canonicalPath.mjs';
import { isBulkDelete, confirmBulkDelete, confirmFirstLibraryDelete } from './bulkGuard.mjs';
import { getMappingById, effectiveGlobalMode, LEGACY_MAPPING_ID } from './mappings.mjs';

/** @type {import('./trackingStore.mjs').TrackingStore | null} */
let _store = null;

/**
 * Per-key promise chain. Each lock key serializes operations so two
 * concurrent moveFolders on the same collection don't race. Keyed by either
 * `collection:<key>` or `attachment:<key>` or `path:<absPath>`.
 * @type {Map<string, Promise>}
 */
const _locks = new Map();

/**
 * Concurrency cap for the per-child rewrite passes in `_moveFolder`
 * (WP-C #1). Each child still acquires its own `attachment:<key>` lock,
 * which guarantees per-attachment serialization; this cap merely limits
 * the OUTER parallelism so a folder with thousands of tracked children
 * doesn't queue thousands of microtasks at once. 8 strikes a reasonable
 * balance: enough to overlap async tracking-store mutations without
 * flooding the event loop. Different children acquire DIFFERENT locks
 * so they can run truly in parallel; same-key children would serialize
 * naturally on their shared lock chain.
 */
const CHILD_REWRITE_CONCURRENCY = 8;

/**
 * Wire the executor's dependency on the tracking store. Called by the
 * SyncCoordinator (Phase A6) after the store is initialized.
 * @param {{trackingStore: import('./trackingStore.mjs').TrackingStore}} ctx
 */
export function init(ctx) {
  _store = ctx?.trackingStore ?? null;
}

/** Test seam — drop injected state. */
export function reset() {
  _store = null;
  _locks.clear();
}

/** Test seam — expose current store (read-only). */
export function _getStore() {
  return _store;
}

/**
 * Acquire a serial lock on `key` and run `fn` once any prior operation on
 * the same key has settled (resolved or rejected). Returns whatever `fn`
 * returns. Errors from `fn` propagate to the caller of `_withLock`; they
 * don't poison the lock chain for the next caller.
 */
function _withLock(key, fn) {
  const prev = _locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _locks.set(key, next);
  // Clean up the map entry when this op is no longer the tail.
  next.finally(() => {
    if (_locks.get(key) === next) _locks.delete(key);
  }).catch(() => { /* swallow — caller already handled */ });
  return next;
}

/**
 * Inline semaphore — run `worker(item)` against every item in `items`
 * with at most `cap` invocations in flight at once. Resolves after every
 * worker has settled (resolved or rejected). Errors are NOT propagated:
 * each worker is responsible for its own error handling (the existing
 * `_withLock`-wrapped rewrite blocks already swallow per-record errors
 * by re-reading the live record under the lock and bailing if anything
 * is amiss).
 *
 * Used by `_moveFolder` (WP-C #1) to overlap per-child rewrites without
 * violating the per-attachment lock contract: each worker still acquires
 * its own `attachment:<key>` lock and re-reads under it.
 */
async function _runWithConcurrency(items, cap, worker) {
  if (!Array.isArray(items) || items.length === 0) return;
  const effectiveCap = Math.max(1, Math.min(cap, items.length));
  let cursor = 0;
  const runners = [];
  for (let i = 0; i < effectiveCap; i++) {
    runners.push((async () => {
      // Each runner pulls the next index until the queue is drained.
      // Reading `cursor` synchronously between awaits is safe in single-
      // threaded JS — the increment happens before any await inside the
      // worker, so two runners can't claim the same index.
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) return;
        try {
          await worker(items[idx]);
        } catch (e) {
          // Per-record errors are swallowed at this layer — the worker
          // is responsible for surfacing via warningSink or store state.
          Zotero.logError(`[WatchFolder] mirrorExecutor _runWithConcurrency: ${e?.message ?? e}`);
        }
      }
    })());
  }
  await Promise.all(runners);
}

/**
 * Execute a MirrorAction. Dispatches by `action.type`; per-action
 * implementations apply their own locks and tracking-store updates.
 *
 * @param {{type: string, payload: any}} action
 * @returns {Promise<{ok: boolean, reason?: string, error?: string}>}
 */
export async function execute(action) {
  if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
    return { ok: false, reason: 'invalid-action' };
  }
  const payload = action.payload ?? {};
  switch (action.type) {
    case 'createFolder':         return _createFolder(payload);
    case 'moveFolder':           return _moveFolder(payload);
    case 'renameFolder':         return _moveFolder(payload); // alias
    // Direction-specific folder deletion (spec risk #5). The Zotero side
    // and the disk side mean very different things, so they get distinct
    // handlers + conflict gates. `deleteFolder` is kept as a back-compat
    // alias for the Zotero-collection-deleted direction (its historical
    // behavior: trash the LOCAL folder).
    case 'zoteroCollectionDeleted': return _zoteroCollectionDeleted(payload);
    case 'deleteFolder':            return _zoteroCollectionDeleted(payload); // alias
    case 'localFolderDeleted':      return _localFolderDeleted(payload);
    case 'moveItem':             return _moveItem(payload);
    case 'addItemMembership':    return _addItemMembership(payload);
    case 'removeItemMembership': return _removeItemMembership(payload);
    default:                     return { ok: false, reason: 'unknown-action' };
  }
}

// ─── Conflict gate (A5) ───────────────────────────────────────────────────

/**
 * Conflict gate. Returns `{ok: true}` only when the file's current bytes
 * still match the `lastSyncedHash` recorded at last sync. If the user has
 * edited the file locally since then, the operation must be refused — the
 * canonical example is "user touched the file, then Zotero moved the item
 * between collections, and Mode 2 wants to move the local file." We don't
 * want to silently relocate user-edited content.
 *
 * Returns:
 *   { ok: true }                                — safe
 *   { ok: false, reason: 'missing-file' }       — file vanished
 *   { ok: false, reason: 'hash-drifted', currentHash, recordedHash }
 *   { ok: false, reason: 'invalid-record' }     — no path or no recorded hash
 *
 * @param {object} record - FileRecord.
 * @param {string} absPath - Absolute path to the file on disk.
 */
export async function canSafelyMove(record, absPath) {
  if (!record || !absPath) return { ok: false, reason: 'invalid-record' };
  if (!record.lastSyncedHash) {
    // No baseline → we have nothing to compare against. Treat as unsafe so
    // we don't move a file whose state we never validated.
    return { ok: false, reason: 'invalid-record' };
  }
  let exists = false;
  try {
    exists = await IOUtils.exists(absPath);
  } catch (e) {
    return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
  }
  if (!exists) return { ok: false, reason: 'missing-file' };
  // Delete-safety gate: hash the file DIRECTLY, never via the
  // (path, size, mtime) hash cache. A mtime-preserving same-size overwrite
  // (`rsync -t`, `touch`-then-edit, some cloud clients) yields a stale cache
  // HIT — which would let this gate approve MOVING locally-edited bytes, a
  // fail-OPEN that violates the delete-safety contract. The cache is a
  // read-avoidance optimization for the scan path only; this gate must be
  // authoritative, so it always recomputes.
  let currentHash = null;
  try {
    currentHash = await getFileHash(absPath);
  } catch (_e) {
    currentHash = null;
  }
  if (!currentHash) return { ok: false, reason: 'hash-failed' };
  if (currentHash !== record.lastSyncedHash) {
    return {
      ok: false,
      reason: 'hash-drifted',
      currentHash,
      recordedHash: record.lastSyncedHash,
    };
  }
  return { ok: true };
}

/**
 * Freshness gate for propagating a LOCAL deletion to Zotero. Before we trash
 * a Zotero attachment because its local file disappeared, verify the
 * Zotero-stored attachment file still matches `record.lastSyncedHash` — i.e.
 * the Zotero side has NOT changed since the last successful sync. If we
 * cannot prove it's unchanged (no baseline hash, or the stored file is
 * unavailable / not yet downloaded by file-sync), we BLOCK the deletion
 * (spec §"Zotero-side freshness protection for local-file deletion").
 *
 * This is the Zotero-side mirror of `canSafelyMove` (which gates the LOCAL
 * side). Both deletion directions must clear the appropriate gate before any
 * destructive action.
 *
 * Returns:
 *   { ok: true }                                — Zotero side unchanged, safe
 *   { ok: false, reason: 'invalid-record' }     — missing args
 *   { ok: false, reason: 'no-baseline' }        — record has no lastSyncedHash
 *   { ok: false, reason: 'file-unavailable' }   — stored file missing / not downloaded
 *   { ok: false, reason: 'hash-drifted', currentHash, recordedHash }
 *
 * @param {object} record - FileRecord.
 * @param {object} attachmentItem - Zotero attachment Item.
 */
export async function canSafelyTrashZoteroAttachment(record, attachmentItem) {
  if (!record || !attachmentItem) return { ok: false, reason: 'invalid-record' };
  if (!record.lastSyncedHash) return { ok: false, reason: 'no-baseline' };
  let storedPath = null;
  try {
    if (typeof attachmentItem.getFilePathAsync === 'function') {
      storedPath = await attachmentItem.getFilePathAsync();
    } else if (typeof attachmentItem.getFilePath === 'function') {
      storedPath = attachmentItem.getFilePath();
    }
  } catch (_e) {
    storedPath = null;
  }
  // getFilePathAsync() resolves to `false` when the file isn't available
  // (linked-missing, or file-sync hasn't downloaded it yet).
  if (!storedPath) return { ok: false, reason: 'file-unavailable' };
  let exists = false;
  try { exists = await IOUtils.exists(storedPath); } catch (_e) { exists = false; }
  if (!exists) return { ok: false, reason: 'file-unavailable' };
  // Delete-safety gate: recompute directly (see canSafelyMove) — never trust
  // the (path, size, mtime) cache when a Zotero attachment is about to be
  // trashed, or a mtime-preserving drift could pass as "unchanged".
  let currentHash = null;
  try { currentHash = await getFileHash(storedPath); } catch (_e) { currentHash = null; }
  if (!currentHash) return { ok: false, reason: 'file-unavailable' };
  if (currentHash !== record.lastSyncedHash) {
    return {
      ok: false,
      reason: 'hash-drifted',
      currentHash,
      recordedHash: record.lastSyncedHash,
    };
  }
  return { ok: true };
}

// ─── Path helpers ─────────────────────────────────────────────────────────

function _watchRoot(ctx) {
  // Multi-mapping: each action carries its owning mapping's watch root via ctx.
  // Legacy single-root (ctx null / no mapping): fall back to the global pref, so
  // every existing call path is byte-identical.
  const root = (ctx && ctx.sourcePath) || getPref('sourcePath');
  if (!root) throw new Error('mirrorExecutor: sourcePath pref not set');
  return root;
}

/**
 * Resolve the owning mapping context for an action payload. Returns the mapping
 * for `payload.mappingId`, or `null` for legacy single-root actions (which then
 * fall back to the global scalar prefs everywhere ctx is consumed). Never
 * throws — an unknown id degrades to the legacy fallback.
 *
 * @param {{mappingId?: string}} [payload]
 * @returns {import('./mappings.mjs').MappingContext|null}
 * @private
 */
function _ctxFor(payload) {
  const id = payload && payload.mappingId;
  if (!id) return null;
  try {
    return getMappingById(id) || null;
  } catch (_e) {
    return null;
  }
}

/**
 * Resolve a "path-like" value (relative-to-watchRoot OR already absolute)
 * into a platform-native absolute path. Idempotent — an already-absolute
 * input is returned unchanged. Empty / null returns the watch-root.
 *
 * v2 spec says CollectionRecord.localPath / FileRecord.localPath +
 * canonicalLocalPath are sync-root-relative. But watchFolder._processNewFile
 * (and related legacy code) still write absolute paths to those fields
 * (schema-drift bug tracked separately). Until that gets migrated, this
 * function tolerates both representations so the executor doesn't
 * double-join — which would produce paths like
 * `/watch//tmp/watch/file.pdf` and surface as bogus missing-file errors
 * (seen live during CONF.1).
 *
 * @param {string} relOrAbs
 * @param {import('./mappings.mjs').MappingContext|null} [ctx] - Owning mapping;
 *   resolves the correct watch root in the multi-mapping model.
 */
function _absPath(relOrAbs, ctx) {
  const root = _watchRoot(ctx);
  if (!relOrAbs || relOrAbs === '') return root;
  // Already absolute? POSIX uses leading '/', Windows uses 'C:\…' or
  // 'C:/…'. Return as-is rather than joining with the watch root.
  if (relOrAbs.startsWith('/')) return relOrAbs;
  if (/^[A-Za-z]:[\\/]/.test(relOrAbs)) return relOrAbs;
  const segments = relOrAbs.split('/').filter((s) => s.trim() !== '');
  if (segments.length === 0) return root;
  return PathUtils.join(root, ...segments);
}

/**
 * If `path` is `oldRel` or sits under `oldRel + '/'`, rewrite the prefix
 * to `newRel`. Otherwise return `path` unchanged. Used by moveFolder's
 * second-pass canonicalLocalPath fixup.
 */
function _rewriteIfUnder(path, oldRel, oldPrefix, newRel) {
  if (typeof path !== 'string' || !path) return path;
  if (path === oldRel) return newRel;
  if (path.startsWith(oldPrefix)) return newRel + path.slice(oldRel.length);
  return path;
}

// ─── Action handlers ──────────────────────────────────────────────────────

async function _createFolder(payload) {
  const { collectionKey, parentCollectionKey, relativePath } = payload;
  if (!collectionKey || typeof relativePath !== 'string' || relativePath === '') {
    return { ok: false, reason: 'invalid-payload' };
  }
  const ctx = _ctxFor(payload);
  return _withLock(`collection:${collectionKey}`, async () => {
    let abs;
    try { abs = _absPath(relativePath, ctx); }
    catch (e) { return { ok: false, reason: 'no-watch-root', error: String(e?.message ?? e) }; }
    try {
      await IOUtils.makeDirectory(abs, { ignoreExisting: true, createAncestors: true });
    } catch (e) {
      Zotero.logError(`[WatchFolder] mirrorExecutor createFolder ${abs}: ${e?.message ?? e}`);
      reportWarning({
        category: WARNING_CATEGORY.IO_ERROR,
        actionType: 'createFolder',
        collectionKey,
        path: relativePath,
        reason: 'mkdir-failed',
        message: `Failed to create folder "${relativePath}": ${e?.message ?? e}`,
      });
      return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
    }
    if (_store) {
      // Preserve any existing record's state (e.g. OUT_OF_SCOPE_SUPPRESSED)
      // rather than clobbering it with CLEAN. A re-emitted add event on a
      // collection the user previously detached must not silently undo
      // their suppression decision.
      const existing = _store.getCollectionRecord(collectionKey);
      _store.add(createCollectionRecord({
        localPath: relativePath,
        zoteroCollectionKey: collectionKey,
        parentCollectionKey: parentCollectionKey ?? existing?.parentCollectionKey ?? null,
        state: existing?.state ?? STATE.CLEAN,
      }));
      try { await _store.save(); } catch (_e) { /* logged inside save() */ }
    }
    Zotero.debug(`[WatchFolder] mirrorExecutor: createFolder ${relativePath} ok`);
    return { ok: true };
  });
}

async function _moveFolder(payload) {
  const {
    collectionKey,
    oldRelativePath,
    newRelativePath,
    newParentCollectionKey,
  } = payload;
  if (!collectionKey
      || typeof newRelativePath !== 'string' || newRelativePath === ''
      || typeof oldRelativePath !== 'string' || oldRelativePath === '') {
    // oldRelativePath MUST be a non-empty string. An empty/undefined value
    // would resolve to the watch-root itself; the executor would then try
    // to move the entire watch folder into one of its own subdirectories.
    return { ok: false, reason: 'invalid-payload' };
  }
  return _withLock(`collection:${collectionKey}`, async () => {
    const ctx = _ctxFor(payload);
    let oldAbs, newAbs;
    try {
      oldAbs = _absPath(oldRelativePath, ctx);
      newAbs = _absPath(newRelativePath, ctx);
    } catch (e) {
      return { ok: false, reason: 'no-watch-root', error: String(e?.message ?? e) };
    }
    if (oldAbs === newAbs) {
      Zotero.debug(`[WatchFolder] mirrorExecutor: moveFolder no-op (${newRelativePath})`);
      return { ok: true, reason: 'no-op' };
    }
    // Fail-closed pre-flight (ZW10-MIR-01/02), before ANY IO: a missing
    // source or an existing destination means no move at all. 'already-moved'
    // (source gone, destination present — or, on a case-insensitive disk, the
    // folder already carries the new letter case) is chiefly the plugin's own
    // echo of a Finder rename — watchFolder._renameTrackedCollection renames the
    // collection with saveTx(), Zotero runs this observer inside that save,
    // and it rewrites the tracking records itself right afterwards — so
    // neither disk nor tracking is touched here. Outside that echo (a stale
    // record, another device's synced rename) the next scan's hash-anchored
    // rename detection re-homes the record; adopting the destination here
    // could bind an unrelated folder to this collection. 'case-only-rename'
    // (ZW311-DS-05/F5) is a genuine Zotero-side rename that changes only the
    // letter case: it goes through a temporary name below.
    const refusal = {
      actionType: 'moveFolder', collectionKey, noun: 'folder',
      fromPath: oldRelativePath, toPath: newRelativePath,
    };
    const pre = await _preflightMove(oldAbs, newAbs);
    const caseOnlyRename = !pre.ok && pre.reason === 'case-only-rename';
    if (!pre.ok && !caseOnlyRename) return _reportRefusedMove(pre, refusal);
    if (_store) {
      // A destination another collection record still claims (e.g. one whose
      // folder is gone from disk) is refused as well: moving there would hand
      // that record — and anything later acting on it — this folder. Only an
      // ORPHANED claimant is cleaned up (tracking only) instead of blocking.
      const self = _store.getCollectionRecord(collectionKey);
      const claimant = await _clearFolderDestination({
        collectionKey, oldRelativePath, newRelativePath, newAbs,
        mappingIds: _mappingIdsFor(self, payload), ctx,
      });
      if (claimant) {
        return _reportRefusedMove({ ok: false, reason: 'destination-tracked', claimedBy: claimant.zoteroCollectionKey }, refusal);
      }
    }
    let moveResult;
    // Where tracking ends up: the destination, or (F3) the temporary folder an
    // interrupted case rename left behind — tracking must match the disk, or
    // the next scan's rename detection would rename the COLLECTION to the
    // temporary name.
    let trackRel = newRelativePath;
    if (caseOnlyRename) {
      // Same parent directory (the pre-flight verified the on-disk spelling),
      // so no parent to create. Reports its own warnings on failure.
      moveResult = _renameFolderCaseOnly(oldAbs, newAbs, refusal);
      if (!moveResult.ok) {
        if (moveResult.reason !== 'case-rename-incomplete' || !moveResult.tmpPath) return moveResult;
        const slash = oldRelativePath.lastIndexOf('/');
        const parentRel = slash >= 0 ? oldRelativePath.slice(0, slash) : '';
        trackRel = (parentRel ? parentRel + '/' : '') + PathUtils.filename(moveResult.tmpPath);
      }
    } else {
      // Pre-create the destination's parent so a cross-parent rename works.
      const parent = PathUtils.parent(newAbs);
      if (parent && parent !== newAbs) {
        try {
          await IOUtils.makeDirectory(parent, { ignoreExisting: true, createAncestors: true });
        } catch (e) {
          Zotero.logError(`[WatchFolder] mirrorExecutor moveFolder mkparent ${parent}: ${e?.message ?? e}`);
          reportWarning({
            category: WARNING_CATEGORY.IO_ERROR,
            actionType: 'moveFolder',
            collectionKey,
            path: newRelativePath,
            reason: 'mkparent-failed',
            message: `Failed to create destination parent for "${newRelativePath}": ${e?.message ?? e}`,
          });
          return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
        }
      }
      moveResult = await _moveNoOverwrite(oldAbs, newAbs, { isDirectory: true });
      if (!moveResult.ok) {
        _reportFailedMove(moveResult, {
          actionType: 'moveFolder', collectionKey, noun: 'folder',
          path: newRelativePath, fromPath: oldRelativePath, toPath: newRelativePath,
        });
        return moveResult;
      }
    }

    if (_store) {
      // Replace the collection record. add() handles both insert and update
      // (the Map is keyed by zoteroCollectionKey).
      const existing = _store.getCollectionRecord(collectionKey);
      _store.add(createCollectionRecord({
        localPath: trackRel,
        zoteroCollectionKey: collectionKey,
        parentCollectionKey: (typeof newParentCollectionKey !== 'undefined')
          ? (newParentCollectionKey ?? null)
          : (existing?.parentCollectionKey ?? null),
        state: existing?.state ?? STATE.CLEAN,
      }));
      // F1: re-key DESCENDANT collection records too (as
      // watchFolder._renameTrackedCollection does). Left at the old path they
      // go stale — and after a case-only rename on a case-insensitive disk the
      // stale path still RESOLVES, so later folder actions matched none of
      // their files (skipping the per-file safety checks).
      const descMappingIds = _mappingIdsFor(existing, payload);
      const descPrefix = oldRelativePath + '/';
      for (const c of _store.getAllOfType('collection')) {
        if (!c || c.zoteroCollectionKey === collectionKey) continue;
        if (typeof c.localPath !== 'string' || !c.localPath.startsWith(descPrefix)) continue;
        if (!descMappingIds.has(c.mappingId || LEGACY_MAPPING_ID)) continue;
        _store.add(createCollectionRecord({ ...c, localPath: trackRel + c.localPath.slice(oldRelativePath.length) }));
      }
      // Rewrite child file records. Two passes: (1) match on `localPath`
      // to rewrite the Map key + canonicalLocalPath when it equals
      // localPath; (2) match on `canonicalLocalPath` only — covers
      // multi-collection items whose canonical sits under the moved
      // subtree but whose own localPath does NOT (e.g. file lives in
      // collection B but its canonical is collection A which just got
      // renamed). Without pass 2 the canonical pointer would dangle.
      //
      // WP-C #1 perf: parallelize the OUTER loop with a concurrency cap
      // (CHILD_REWRITE_CONCURRENCY). Per-attachment correctness is still
      // guaranteed by the inner `attachment:<key>` lock + re-read under
      // the lock — different children acquire DIFFERENT locks, so they
      // can run in parallel without violating the per-key serialization
      // contract.
      const prefix = oldRelativePath + '/';
      const files = _store.getAllOfType('file');
      const rewritten = new Set();
      // (The earlier TODO suggesting getAllByAttachmentKey here was
      // misplaced — this filter is path-prefix based, not key based.
      // O(n) scan is unavoidable without a per-prefix index.)

      // Pass 1: rewrite localPath + canonicalLocalPath for records whose
      // localPath sits under the moved subtree.
      const pass1Targets = [];
      for (const f of files) {
        const matchesExact = f.localPath === oldRelativePath;
        const matchesNested = f.localPath.startsWith(prefix);
        if (!matchesExact && !matchesNested) continue;
        if (!f.zoteroAttachmentKey) continue; // skip: would collide on `attachment:undefined`
        pass1Targets.push(f);
      }
      await _runWithConcurrency(pass1Targets, CHILD_REWRITE_CONCURRENCY, async (f) => {
        await _withLock(`attachment:${f.zoteroAttachmentKey}`, async () => {
          // Re-read under the lock — a concurrent moveItem completed between
          // the outer enumeration and the lock acquisition may have moved
          // the record out of the subtree.
          const live = _store.getByAttachmentKey(f.zoteroAttachmentKey);
          if (!live) return;
          const stillExact = live.localPath === oldRelativePath;
          const stillNested = live.localPath.startsWith(prefix);
          if (!stillExact && !stillNested) return;
          const suffix = stillExact ? '' : live.localPath.slice(oldRelativePath.length);
          const newPath = trackRel + suffix;
          const wasCanonical = live.canonicalLocalPath === live.localPath;
          const newCanonical = wasCanonical
            ? newPath
            : _rewriteIfUnder(live.canonicalLocalPath, oldRelativePath, prefix, trackRel);
          // localPath is the Map key — must remove + re-add to re-key.
          _store.remove(live.localPath);
          _store.add(createFileRecord({
            ...live,
            localPath: newPath,
            canonicalLocalPath: newCanonical,
          }));
          rewritten.add(live.zoteroAttachmentKey);
        });
      });

      // Pass 2: canonicalLocalPath fixup for records whose localPath is
      // OUTSIDE the moved subtree (multi-collection items). Split into
      // unlocked (no attachment key) and locked (has key) groups so the
      // locked group can run in parallel under the same cap.
      const pass2Locked = [];
      for (const f of _store.getAllOfType('file')) {
        if (rewritten.has(f.zoteroAttachmentKey)) continue;
        if (!f.zoteroAttachmentKey) {
          // No attachment key → cannot lock safely; mirror previous unlocked behavior.
          const newCanonical = _rewriteIfUnder(f.canonicalLocalPath, oldRelativePath, prefix, trackRel);
          if (newCanonical === f.canonicalLocalPath) continue;
          _store.update(f.localPath, { canonicalLocalPath: newCanonical });
          continue;
        }
        pass2Locked.push(f);
      }
      await _runWithConcurrency(pass2Locked, CHILD_REWRITE_CONCURRENCY, async (f) => {
        await _withLock(`attachment:${f.zoteroAttachmentKey}`, async () => {
          const live = _store.getByAttachmentKey(f.zoteroAttachmentKey);
          if (!live) return;
          const newCanonical = _rewriteIfUnder(live.canonicalLocalPath, oldRelativePath, prefix, trackRel);
          if (newCanonical === live.canonicalLocalPath) return;
          _store.update(live.localPath, { canonicalLocalPath: newCanonical });
        });
      });
      try { await _store.save(); } catch (_e) { /* logged */ }
    }
    Zotero.debug(`[WatchFolder] mirrorExecutor: moveFolder ${oldRelativePath} → ${trackRel} ${moveResult.ok ? 'ok' : `incomplete (${moveResult.reason}); tracking follows the folder`}`);
    return moveResult;
  });
}

/**
 * `zoteroCollectionDeleted` direction (spec risk #5): a Zotero collection
 * was deleted, so the corresponding LOCAL folder should be trashed. The
 * local files still exist on disk, so the conflict gate is the LOCAL-hash
 * one (`canSafelyMove`) applied per child before the recursive move.
 * Historically this was `deleteFolder`; that name remains a dispatch alias.
 */
async function _zoteroCollectionDeleted(payload) {
  const { collectionKey, oldRelativePath } = payload;
  if (!collectionKey) return { ok: false, reason: 'invalid-payload' };
  return _withLock(`collection:${collectionKey}`, async () => {
    const ctx = _ctxFor(payload);
    const mode = effectiveGlobalMode();

    // Mode 1 doesn't run the coordinator, so this path isn't reached
    // there. Mode 2 keeps warn-only semantics — local folder untouched,
    // collection record flipped to suppressed, user can resolve via the
    // Phase B folder-resolution UX.
    if (mode !== 'mode3') {
      if (_store) {
        const existing = _store.getCollectionRecord(collectionKey);
        if (existing) {
          _store.add(createCollectionRecord({
            ...existing,
            state: STATE.OUT_OF_SCOPE_SUPPRESSED,
          }));
          try { await _store.save(); } catch (_e) { /* logged */ }
        }
      }
      reportWarning({
        category: WARNING_CATEGORY.SUPPRESSED,
        actionType: 'deleteFolder',
        collectionKey,
        path: oldRelativePath || null,
        reason: 'warn-only-mode2',
        message: `Folder deletion suppressed (Mode 2): "${oldRelativePath || collectionKey}"`,
      });
      Zotero.debug(`[WatchFolder] mirrorExecutor: deleteFolder ${oldRelativePath || collectionKey} suppressed (Mode 2 warn-only)`);
      return { ok: false, reason: 'warn-only-mode2' };
    }

    // First-arm whole-library-delete gate: the first Mode-3 deletion under
    // library scope must be explicitly acknowledged (whole-library blast
    // radius). Refuses if declined or no UI — fail-safe.
    if (!(await confirmFirstLibraryDelete({ scopeMode: getScopeMode(ctx) }))) {
      Zotero.debug(`[WatchFolder] mirrorExecutor: zoteroCollectionDeleted ${oldRelativePath || collectionKey} blocked — library-scale deletion not acknowledged`);
      return { ok: false, reason: 'library-delete-not-acknowledged' };
    }

    // Mode 3 — safe-delete: recursive move into plugin trash, drop the
    // collection record + child file records. The contained files are
    // NOT individually tombstoned (the Zotero attachments weren't
    // trashed — only their collection membership was removed; they may
    // still live in other collections). Recovery for "I want this
    // folder back" is via the file manager moving the dir out of
    // `.zotero-watch-trash/`; future work could add a "restore folder"
    // UX in prefs (filed under Track D).
    if (!oldRelativePath) {
      // No path → can't compute a destination. Fall back to dropping
      // tracking + warning the user.
      if (_store) _store.removeCollectionRecord(collectionKey);
      try { if (_store) await _store.save(); } catch (_e) { /* logged */ }
      reportWarning({
        category: WARNING_CATEGORY.SUPPRESSED,
        actionType: 'deleteFolder',
        collectionKey,
        path: null,
        reason: 'no-path',
        message: `Folder deletion: no local path recorded for collection ${collectionKey} — tracking dropped, disk untouched.`,
      });
      return { ok: true, reason: 'no-path' };
    }

    const TRASH_DIRNAME = '.zotero-watch-trash';
    let srcAbs;
    try { srcAbs = _absPath(oldRelativePath, ctx); }
    catch (e) { return { ok: false, reason: 'no-watch-root', error: String(e?.message ?? e) }; }

    // Source already gone? Just drop tracking + return success — the
    // disk is already in the desired post-delete state. An existence check
    // that ERRORS proves nothing, so it keeps tracking and refuses instead.
    let srcExists;
    try {
      srcExists = await IOUtils.exists(srcAbs);
    } catch (e) {
      return _reportRefusedMove({ ok: false, reason: 'io-error', error: String(e?.message ?? e) }, {
        actionType: 'deleteFolder', collectionKey, noun: 'folder',
        fromPath: oldRelativePath, toPath: `${TRASH_DIRNAME}/${oldRelativePath}`,
      });
    }
    if (!srcExists) {
      _dropCollectionAndChildren(collectionKey, oldRelativePath);
      try { if (_store) await _store.save(); } catch (_e) { /* logged */ }
      Zotero.debug(`[WatchFolder] mirrorExecutor: deleteFolder ${oldRelativePath} — source already missing, tracking dropped`);
      return { ok: true, reason: 'already-missing' };
    }

    // Bulk-delete protection (Track C). Count tracked files inside the
    // subtree about to be moved; if it crosses the threshold, prompt
    // before proceeding. Refusal returns `{ok:false, reason:'bulk-
    // confirm-denied'}` — leaves the disk + tracking store untouched.
    if (_store) {
      const prefix = oldRelativePath + '/';
      const allFiles = _store.getAllOfType('file');
      let affected = 0;
      for (const r of allFiles) {
        if (r.localPath === oldRelativePath
            || (typeof r.localPath === 'string' && r.localPath.startsWith(prefix))) {
          affected++;
        }
      }
      if (isBulkDelete(affected, allFiles.length)) {
        const approved = await confirmBulkDelete({
          action: 'move to plugin trash',
          path: oldRelativePath,
          affectedCount: affected,
          totalTracked: allFiles.length,
        });
        if (!approved) {
          reportWarning({
            category: WARNING_CATEGORY.SUPPRESSED,
            actionType: 'deleteFolder',
            collectionKey,
            path: oldRelativePath,
            reason: 'bulk-confirm-denied',
            message: `Bulk-delete refused: ${affected}/${allFiles.length} tracked file(s) under "${oldRelativePath}" were not moved to plugin trash (user declined or no UI).`,
          });
          return { ok: false, reason: 'bulk-confirm-denied', affectedCount: affected, totalTracked: allFiles.length };
        }
      }
    }

    // Per-child conflict gate (spec risk #1b) — FAIL-CLOSED. Before moving the
    // whole folder into plugin trash, verify EVERY tracked child file can be
    // PROVEN unchanged since last sync (`gate.ok`). Any non-ok outcome —
    // proven drift, a missing baseline hash, a read/IO error, or a hash
    // failure — blocks the whole move; the only exception is `missing-file`
    // (the child is already gone from disk, so there are no local bytes to
    // protect). Any blocked child aborts the entire folder move and flips the
    // blocked records to CONFLICT_BLOCKED; we never trash a child we cannot
    // confirm is unchanged.
    if (_store) {
      const prefix = oldRelativePath + '/';
      const children = _store.getAllOfType('file').filter((r) =>
        r.localPath === oldRelativePath
        || (typeof r.localPath === 'string' && r.localPath.startsWith(prefix)));
      const blocked = [];
      for (const child of children) {
        let childAbs;
        try { childAbs = _absPath(child.localPath, ctx); } catch (_e) { continue; }
        const gate = await canSafelyMove(child, childAbs);
        if (gate.ok) continue;
        if (gate.reason === 'missing-file') continue;
        blocked.push({ child, reason: gate.reason });
      }
      if (blocked.length > 0) {
        for (const { child, reason } of blocked) {
          _store.update(child.localPath, { state: STATE.CONFLICT_BLOCKED });
          reportWarning({
            category: WARNING_CATEGORY.CONFLICT_BLOCKED,
            actionType: 'deleteFolder',
            collectionKey,
            path: child.localPath,
            reason,
            message: `Refused to trash folder "${oldRelativePath}" — child file "${child.localPath}" could not be confirmed unchanged (${reason}). Resolve the conflict first.`,
          });
        }
        try { await _store.save(); } catch (_e) { /* logged */ }
        return { ok: false, reason: 'conflict-blocked', conflictedCount: blocked.length };
      }
    }

    // Compute destination under plugin trash. Collision policy mirrors
    // _moveToPluginTrash (RST.6): never overwrite — suffix with a
    // millisecond timestamp on the folder name.
    let dstRel = `${TRASH_DIRNAME}/${oldRelativePath}`;
    let dstAbs;
    try { dstAbs = _absPath(dstRel, ctx); }
    catch (e) { return { ok: false, reason: 'no-watch-root', error: String(e?.message ?? e) }; }
    if (await IOUtils.exists(dstAbs).catch(() => false)) {
      const stamp = Date.now();
      dstRel = `${TRASH_DIRNAME}/${oldRelativePath}.${stamp}`;
      dstAbs = _absPath(dstRel, ctx);
    }
    // Same fail-closed pre-flight as every other move (ZW10-MIR-02): the
    // (stamped) trash slot must be free and must not sit inside the folder
    // being trashed, and an existence check that errors refuses rather than
    // guesses. On refusal nothing moves and tracking is kept.
    const pre = await _preflightMove(srcAbs, dstAbs);
    if (!pre.ok) {
      return _reportRefusedMove(pre, {
        actionType: 'deleteFolder', collectionKey, noun: 'folder',
        fromPath: oldRelativePath, toPath: dstRel,
      });
    }

    // Pre-create parent so a cross-parent move works.
    const parent = PathUtils.parent(dstAbs);
    if (parent && parent !== dstAbs) {
      try {
        await IOUtils.makeDirectory(parent, { ignoreExisting: true, createAncestors: true });
      } catch (e) {
        Zotero.logError(`[WatchFolder] mirrorExecutor deleteFolder mkparent ${parent}: ${e?.message ?? e}`);
        reportWarning({
          category: WARNING_CATEGORY.IO_ERROR,
          actionType: 'deleteFolder',
          collectionKey,
          path: oldRelativePath,
          reason: 'mkparent-failed',
          message: `Failed to create plugin-trash parent for "${oldRelativePath}": ${e?.message ?? e}`,
        });
        return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
      }
    }

    const moveResult = await _moveNoOverwrite(srcAbs, dstAbs, { isDirectory: true });
    if (!moveResult.ok) {
      _reportFailedMove(moveResult, {
        actionType: 'deleteFolder', collectionKey, noun: 'folder',
        path: oldRelativePath, fromPath: oldRelativePath, toPath: dstRel, toPluginTrash: true,
      });
      return moveResult;
    }

    _dropCollectionAndChildren(collectionKey, oldRelativePath);
    try { if (_store) await _store.save(); } catch (_e) { /* logged */ }
    reportWarning({
      category: WARNING_CATEGORY.SUPPRESSED,
      actionType: 'deleteFolder',
      collectionKey,
      path: oldRelativePath,
      reason: 'moved-to-plugin-trash',
      message: `Folder "${oldRelativePath}" moved to plugin trash → "${dstRel}". Tracking dropped; restore by moving the folder out of .zotero-watch-trash/.`,
    });
    Zotero.debug(`[WatchFolder] mirrorExecutor: deleteFolder ${oldRelativePath} → ${dstRel} ok (Mode 3 plugin trash)`);
    return { ok: true, reason: 'moved-to-plugin-trash', trashPath: dstRel };
  });
}

/**
 * Drop the collection record and every FileRecord whose localPath sits
 * under `relativePath`. Called by `_deleteFolder` after a successful
 * (or already-missing) folder removal. No-op when `_store` is null.
 */
function _dropCollectionAndChildren(collectionKey, relativePath) {
  if (!_store) return;
  _store.removeCollectionRecord(collectionKey);
  if (!relativePath) return;
  const prefix = relativePath + '/';
  const toRemove = [];
  for (const r of _store.getAllOfType('file')) {
    if (r.localPath === relativePath || (typeof r.localPath === 'string' && r.localPath.startsWith(prefix))) {
      toRemove.push(r.localPath);
    }
  }
  for (const p of toRemove) _store.remove(p);
}

/**
 * `localFolderDeleted` direction (spec risk #5): the user deleted a LOCAL
 * folder, so the change should propagate to Zotero. The local files are
 * already gone, so the conflict gate here is the ZOTERO-side freshness one
 * (`canSafelyTrashZoteroAttachment`) — we only trash a Zotero attachment if
 * its stored bytes still match `lastSyncedHash`.
 *
 * Mode 3 (per the approved product decision — bulk-safe-delete):
 *   1. Enumerate tracked child file records under the folder.
 *   2. Bulk-guard once (>10 files or >20% of the tree → confirm).
 *   3. Per child: freshness gate → clean ⇒ trash the Zotero attachment +
 *      drop record; drifted/unverifiable ⇒ CONFLICT_BLOCKED + warn + keep.
 *      Shadow records whose canonical sibling still lives elsewhere are
 *      dropped without trashing the shared attachment (cascading-trash guard).
 *   4. Trash the Zotero collection (recoverable) + drop its record.
 *
 * Mode 2 stays warn-only (mirror of the other direction): flip the
 * collection record to OUT_OF_SCOPE_SUPPRESSED and warn.
 */
async function _localFolderDeleted(payload) {
  const { collectionKey, oldRelativePath } = payload;
  if (!collectionKey) return { ok: false, reason: 'invalid-payload' };
  return _withLock(`collection:${collectionKey}`, async () => {
    const ctx = _ctxFor(payload);
    const mode = effectiveGlobalMode();

    if (mode !== 'mode3') {
      if (_store) {
        const existing = _store.getCollectionRecord(collectionKey);
        if (existing) {
          _store.add(createCollectionRecord({
            ...existing,
            state: STATE.OUT_OF_SCOPE_SUPPRESSED,
          }));
          try { await _store.save(); } catch (_e) { /* logged */ }
        }
      }
      reportWarning({
        category: WARNING_CATEGORY.SUPPRESSED,
        actionType: 'localFolderDeleted',
        collectionKey,
        path: oldRelativePath || null,
        reason: 'warn-only-mode2',
        message: `Local folder removal suppressed (Mode 2): "${oldRelativePath || collectionKey}" — Zotero collection kept.`,
      });
      return { ok: false, reason: 'warn-only-mode2' };
    }

    // First-arm whole-library-delete gate (see _zoteroCollectionDeleted).
    if (!(await confirmFirstLibraryDelete({ scopeMode: getScopeMode(ctx) }))) {
      Zotero.debug(`[WatchFolder] mirrorExecutor: localFolderDeleted ${oldRelativePath || collectionKey} blocked — library-scale deletion not acknowledged`);
      return { ok: false, reason: 'library-delete-not-acknowledged' };
    }

    // Mode 3 — propagate the deletion to Zotero.
    const syncRoot = await resolveSyncRoot(ctx).catch(() => null);
    const libraryID = syncRoot?.libraryID ?? Zotero.Libraries.userLibraryID;

    // Gather tracked child file records (under the folder path).
    let children = [];
    if (_store && oldRelativePath) {
      const prefix = oldRelativePath + '/';
      children = _store.getAllOfType('file').filter((r) =>
        r.localPath === oldRelativePath
        || (typeof r.localPath === 'string' && r.localPath.startsWith(prefix)));
    }

    // Bulk-delete protection — count the attachments that would be trashed.
    if (_store && children.length > 0) {
      const totalTracked = _store.getAllOfType('file').length;
      if (isBulkDelete(children.length, totalTracked)) {
        const approved = await confirmBulkDelete({
          action: 'trash in Zotero (local folder deleted)',
          path: oldRelativePath,
          affectedCount: children.length,
          totalTracked,
        });
        if (!approved) {
          reportWarning({
            category: WARNING_CATEGORY.SUPPRESSED,
            actionType: 'localFolderDeleted',
            collectionKey,
            path: oldRelativePath,
            reason: 'bulk-confirm-denied',
            message: `Bulk Zotero-trash refused: ${children.length}/${totalTracked} attachment(s) under "${oldRelativePath}" left untouched (user declined or no UI).`,
          });
          return { ok: false, reason: 'bulk-confirm-denied', affectedCount: children.length, totalTracked };
        }
      }
    }

    let trashed = 0;
    let blocked = 0;
    for (const child of children) {
      if (!child.zoteroAttachmentKey) { if (_store) _store.remove(child.localPath); continue; }

      // Cascading-trash guard: a shadow (localPath !== canonicalLocalPath)
      // whose canonical sibling still lives elsewhere shares the SAME Zotero
      // attachment — don't trash it. Drop the shadow record only.
      const isShadow = child.localPath !== child.canonicalLocalPath;
      if (isShadow && _store) {
        const canonical = _store.getAllByAttachmentKey(child.zoteroAttachmentKey)
          .find((r) => r.localPath === r.canonicalLocalPath && r !== child);
        if (canonical) {
          _store.remove(child.localPath);
          continue;
        }
      }

      let item = null;
      try {
        item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, child.zoteroAttachmentKey);
      } catch (_e) { item = null; }
      if (!item) {
        // Attachment already gone from Zotero — nothing to trash.
        if (_store) _store.remove(child.localPath);
        continue;
      }

      const gate = await canSafelyTrashZoteroAttachment(child, item);
      if (!gate.ok) {
        if (_store) _store.update(child.localPath, { state: STATE.CONFLICT_BLOCKED });
        blocked++;
        reportWarning({
          category: WARNING_CATEGORY.CONFLICT_BLOCKED,
          actionType: 'localFolderDeleted',
          attachmentKey: child.zoteroAttachmentKey,
          collectionKey,
          path: child.localPath,
          reason: gate.reason,
          message: `Refused to trash Zotero attachment for "${child.localPath}" — ${gate.reason === 'hash-drifted' ? 'Zotero copy changed since last sync' : gate.reason}. Local folder was deleted; resolve before propagating.`,
        });
        continue;
      }

      try {
        if (!item.deleted) {
          item.deleted = true;
          await item.saveTx();
        }
        trashed++;
      } catch (e) {
        Zotero.logError(`[WatchFolder] mirrorExecutor localFolderDeleted trash ${child.zoteroAttachmentKey}: ${e?.message ?? e}`);
      }
      if (_store) _store.remove(child.localPath);
    }

    // Trash the Zotero collection itself (recoverable) — but only if no
    // child was conflict-blocked (a blocked child means the folder isn't
    // safely empty yet; keep the collection so the user can resolve).
    let collectionTrashed = false;
    if (blocked === 0) {
      try {
        const collection = Zotero.Collections.getByLibraryAndKey
          ? Zotero.Collections.getByLibraryAndKey(libraryID, collectionKey)
          : null;
        if (collection) {
          if (!collection.deleted) {
            collection.deleted = true;
            await collection.saveTx();
          }
          collectionTrashed = true;
        }
      } catch (e) {
        Zotero.logError(`[WatchFolder] mirrorExecutor localFolderDeleted trash collection ${collectionKey}: ${e?.message ?? e}`);
      }
      if (_store) _store.removeCollectionRecord(collectionKey);
    }

    try { if (_store) await _store.save(); } catch (_e) { /* logged */ }
    reportWarning({
      category: WARNING_CATEGORY.SUPPRESSED,
      actionType: 'localFolderDeleted',
      collectionKey,
      path: oldRelativePath || null,
      reason: blocked > 0 ? 'partial-conflict' : 'propagated-to-zotero',
      message: `Local folder "${oldRelativePath || collectionKey}" deleted → trashed ${trashed} Zotero attachment(s)${blocked > 0 ? `, ${blocked} blocked (conflict)` : ''}${collectionTrashed ? ', collection trashed' : ''}.`,
    });
    Zotero.debug(`[WatchFolder] mirrorExecutor: localFolderDeleted ${oldRelativePath || collectionKey} — trashed=${trashed} blocked=${blocked} collectionTrashed=${collectionTrashed}`);
    return { ok: true, reason: blocked > 0 ? 'partial-conflict' : 'propagated-to-zotero', trashed, blocked, collectionTrashed };
  });
}

async function _moveItem(payload) {
  const { attachmentKey, oldCanonicalPath, newCanonicalPath, newCanonicalCollectionKey } = payload;
  if (!attachmentKey || typeof newCanonicalPath !== 'string' || !oldCanonicalPath) {
    return { ok: false, reason: 'invalid-payload' };
  }
  return _withLock(`attachment:${attachmentKey}`, async () => {
    if (oldCanonicalPath === newCanonicalPath) return { ok: true, reason: 'no-op' };
    const ctx = _ctxFor(payload);

    // Re-read the live record AFTER acquiring the lock. A prior action in the
    // same scan-cycle batch (e.g. a moveFolder that rewrote child paths) may
    // have made the queued payload's oldCanonicalPath stale. Trusting the
    // payload here surfaced as spurious missing-file / wrong-source moves.
    // Tracked as TODO Track A #3.
    let liveSourcePath = oldCanonicalPath;
    if (_store) {
      const liveRec = _store.getByAttachmentKey(attachmentKey);
      if (liveRec && liveRec.canonicalLocalPath) {
        liveSourcePath = liveRec.canonicalLocalPath;
      }
    }
    if (liveSourcePath === newCanonicalPath) {
      Zotero.debug(`[WatchFolder] mirrorExecutor: moveItem no-op (already at ${newCanonicalPath})`);
      return { ok: true, reason: 'no-op' };
    }

    let oldAbs, newAbs;
    try {
      oldAbs = _absPath(liveSourcePath, ctx);
      newAbs = _absPath(newCanonicalPath, ctx);
    } catch (e) {
      return { ok: false, reason: 'no-watch-root', error: String(e?.message ?? e) };
    }
    if (oldAbs === newAbs) {
      // A relative and a legacy absolute path can name the same file.
      Zotero.debug(`[WatchFolder] mirrorExecutor: moveItem no-op (${newCanonicalPath} is the source)`);
      return { ok: true, reason: 'no-op' };
    }

    const refusal = {
      actionType: 'moveItem', attachmentKey, noun: 'file',
      fromPath: liveSourcePath, toPath: newCanonicalPath,
    };
    const reportMissingSource = () => reportWarning({
      category: WARNING_CATEGORY.MISSING_FILE,
      actionType: 'moveItem',
      attachmentKey,
      path: oldCanonicalPath,
      reason: 'missing-file',
      message: `Cannot move "${oldCanonicalPath}" — file not found on disk`,
    });

    if (_store) {
      const rec = _store.getByAttachmentKey(attachmentKey);
      if (rec) {
        const gate = await canSafelyMove(rec, oldAbs);
        if (!gate.ok) {
          // Mark the record so the user UX can surface it (Phase D).
          if (gate.reason === 'hash-drifted') {
            _store.update(rec.localPath, { state: STATE.CONFLICT_BLOCKED });
            try { await _store.save(); } catch (_e) { /* logged */ }
            reportWarning({
              category: WARNING_CATEGORY.CONFLICT_BLOCKED,
              actionType: 'moveItem',
              attachmentKey,
              path: oldCanonicalPath,
              reason: 'hash-drifted',
              message: `Refused to move "${oldCanonicalPath}" — file was edited locally since last sync`,
            });
          } else if (gate.reason === 'missing-file') {
            // Source gone but the destination already holds a file: the move
            // was already made on disk — chiefly the echo of a Finder move that
            // watchFolder._handleFileMoves is applying to Zotero (it re-keys
            // the record itself after its save). No IO, tracking unchanged.
            if (await IOUtils.exists(newAbs).catch(() => false)) {
              return _reportRefusedMove({ ok: false, reason: 'already-moved' }, refusal);
            }
            reportMissingSource();
          } else if (gate.reason === 'invalid-record' || gate.reason === 'hash-failed' || gate.reason === 'io-error') {
            // canSafelyMove rejected for a non-conflict reason — surface it
            // so the user knows the move was dropped. Silent drops here
            // were a review finding (Phase D follow-up).
            reportWarning({
              category: WARNING_CATEGORY.CONFLICT_BLOCKED,
              actionType: 'moveItem',
              attachmentKey,
              path: oldCanonicalPath,
              reason: gate.reason,
              message: `Cannot move "${oldCanonicalPath}" — ${gate.reason} (no safety baseline; move skipped)`,
            });
          }
          Zotero.debug(`[WatchFolder] mirrorExecutor moveItem blocked: ${gate.reason}`);
          return gate;
        }
      }
    }

    // Fail-closed pre-flight (ZW10-MIR-02), before any IO: never move onto an
    // existing file (another item's same-named file, or a case-only alias of
    // the source), and never onto a path another tracked record claims — the
    // re-keyed record below would replace it (same mapping + path key) and
    // leave that item untracked.
    const pre = await _preflightMove(oldAbs, newAbs);
    if (!pre.ok) {
      if (pre.reason === 'source-missing') {
        reportMissingSource();
        return { ok: false, reason: 'missing-file' };
      }
      if (pre.reason === 'case-only-rename') {
        // A genuine letter-case-only rename of a FILE is not mirrored (only the
        // Finder echo is recognised, as 'already-moved'): keep refusing.
        return _reportRefusedMove({ ok: false, reason: 'destination-exists', caseOnly: true, caseDetail: 'file' }, refusal);
      }
      return _reportRefusedMove(pre, refusal);
    }
    if (_store) {
      const self = _store.getByAttachmentKey(attachmentKey);
      // Any record of THIS attachment is "self" (ZW311-F2): a stale or shadow
      // record of the same attachment at the destination leaves no other item
      // untracked when the re-keyed record replaces it, and a file physically
      // there was already refused by the pre-flight above. (Matching only the
      // one record getByAttachmentKey returns refused moving an item back to a
      // path its own stale record still held.)
      const claimant = _trackedClaimant(_store.getAllOfType('file'), {
        dstRel: newCanonicalPath, dstAbs: newAbs,
        mappingIds: _mappingIdsFor(self, payload),
        isSelf: (r) => r.zoteroAttachmentKey === attachmentKey,
      });
      if (claimant) {
        return _reportRefusedMove({ ok: false, reason: 'destination-tracked', claimedBy: claimant.zoteroAttachmentKey || null }, refusal);
      }
    }

    const parent = PathUtils.parent(newAbs);
    if (parent && parent !== newAbs) {
      try {
        await IOUtils.makeDirectory(parent, { ignoreExisting: true, createAncestors: true });
      } catch (e) {
        return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
      }
    }
    const moveResult = await _moveNoOverwrite(oldAbs, newAbs, { isDirectory: false });
    if (!moveResult.ok) {
      _reportFailedMove(moveResult, {
        actionType: 'moveItem', attachmentKey, noun: 'file',
        path: oldCanonicalPath, fromPath: oldCanonicalPath, toPath: newCanonicalPath,
      });
      return moveResult;
    }

    if (_store) {
      const rec = _store.getByAttachmentKey(attachmentKey);
      if (rec) {
        const wasCanonical = rec.canonicalLocalPath === rec.localPath;
        _store.remove(rec.localPath);
        _store.add(createFileRecord({
          ...rec,
          localPath: newCanonicalPath,
          canonicalLocalPath: wasCanonical ? newCanonicalPath : rec.canonicalLocalPath,
          // Keep the canonical-collection field in sync when the caller is
          // re-canonicalizing (A3 path). Undefined → leave existing value.
          canonicalCollectionKey: (typeof newCanonicalCollectionKey !== 'undefined')
            ? (newCanonicalCollectionKey ?? null)
            : rec.canonicalCollectionKey,
        }));
        try { await _store.save(); } catch (_e) { /* logged */ }
      }
    }
    Zotero.debug(`[WatchFolder] mirrorExecutor: moveItem ${oldCanonicalPath} → ${newCanonicalPath} ok`);
    return moveResult;
  });
}

async function _addItemMembership(payload) {
  const { attachmentKey, collectionKey } = payload;
  if (!attachmentKey || !collectionKey) return { ok: false, reason: 'invalid-payload' };
  return _withLock(`attachment:${attachmentKey}`, async () => {
    if (!_store) return { ok: false, reason: 'no-store' };
    const ctx = _ctxFor(payload);
    const rec = _store.getByAttachmentKey(attachmentKey);
    if (!rec) {
      // The collectionWatcher saw a tracked item that we don't have a
      // FileRecord for. Surface this so the user knows there's drift
      // between Zotero and the local tracking store.
      reportWarning({
        category: WARNING_CATEGORY.UNKNOWN_TARGET,
        actionType: 'addItemMembership',
        attachmentKey,
        collectionKey,
        reason: 'unknown-attachment',
        message: `addItemMembership: no tracking record for attachment ${attachmentKey}`,
      });
      return { ok: false, reason: 'unknown-attachment' };
    }
    const set = new Set(rec.collectionMembershipKeys || []);
    const updates = {};
    if (!set.has(collectionKey)) {
      set.add(collectionKey);
      updates.collectionMembershipKeys = Array.from(set);
    }
    // Safety net: if the record was OUT_OF_SCOPE_SUPPRESSED but a
    // sync-root collection is being re-added, clear the suppression.
    // Zotero (or the user) put it back; treat it as actively synced
    // again. Without this, suppression could "stick" through Zotero
    // reparenting flows (RecognizePDF) where remove fires before/after
    // a no-op add on the parent. USER_DETACHED records intentionally
    // stay detached — only the auto-suppressed state auto-clears.
    if (rec.state === STATE.OUT_OF_SCOPE_SUPPRESSED) {
      try {
        const rel = await collectionKeyToRelativePath(collectionKey, ctx);
        if (rel !== null) {
          updates.state = STATE.CLEAN;
          if (!rec.canonicalCollectionKey) updates.canonicalCollectionKey = collectionKey;
        }
      } catch (_e) { /* sync-root unresolvable — leave state alone */ }
    }
    if (Object.keys(updates).length === 0) return { ok: true, reason: 'no-op' };
    _store.update(rec.localPath, updates);
    try { await _store.save(); } catch (_e) { /* logged */ }
    return { ok: true };
  });
}

async function _removeItemMembership(payload) {
  const { attachmentKey, collectionKey } = payload;
  if (!attachmentKey || !collectionKey) return { ok: false, reason: 'invalid-payload' };
  return _withLock(`attachment:${attachmentKey}`, async () => {
    if (!_store) return { ok: false, reason: 'no-store' };
    const ctx = _ctxFor(payload);
    const rec = _store.getByAttachmentKey(attachmentKey);
    if (!rec) return { ok: false, reason: 'unknown-attachment' };
    const next = (rec.collectionMembershipKeys || []).filter((k) => k !== collectionKey);
    if (next.length === (rec.collectionMembershipKeys || []).length) {
      return { ok: true, reason: 'no-op' };
    }
    const updates = { collectionMembershipKeys: next };
    // Suppression decision must be based on SYNC-ROOT memberships only.
    // Per spec: "Remove `paper-a` from all collections UNDER THE SYNC ROOT
    // → Treat as out-of-scope". If the item still lives in (e.g.) Inbox
    // outside the sync root, that doesn't count toward "still synced" —
    // the plugin should still suppress because no sync-root collection
    // references it anymore. Bug discovered live in SUPP.1 MCP run.
    let syncRootMembershipsRemaining = 0;
    for (const k of next) {
      try {
        const rel = await collectionKeyToRelativePath(k, ctx);
        if (rel !== null) syncRootMembershipsRemaining++;
      } catch (_e) { /* sync-root unresolvable — skip count */ }
    }
    // Library scope: losing the last collection membership does NOT take the
    // item out of scope — the whole library is in scope, so the item is now
    // Unfiled. Keep it syncing (state unchanged), clear the canonical key
    // (null = Unfiled/root); itemMembershipHandler recomputes the canonical and
    // moves the file to the watch-folder root. No suppression, no warning.
    const libraryScope = getScopeMode(ctx) === 'library';
    if (syncRootMembershipsRemaining === 0 && !libraryScope) {
      updates.state = STATE.OUT_OF_SCOPE_SUPPRESSED;
      if (rec.canonicalCollectionKey) {
        updates.canonicalCollectionKey = null;
      }
    } else if (syncRootMembershipsRemaining === 0 && libraryScope) {
      // Unfiled now — drop the canonical key, keep syncing.
      if (rec.canonicalCollectionKey) updates.canonicalCollectionKey = null;
    } else if (rec.canonicalCollectionKey === collectionKey) {
      // Canonical was just dropped; clear it so A3 can pick a new one.
      updates.canonicalCollectionKey = null;
    }
    _store.update(rec.localPath, updates);
    try { await _store.save(); } catch (_e) { /* logged */ }
    if (syncRootMembershipsRemaining === 0 && !libraryScope) {
      reportWarning({
        category: WARNING_CATEGORY.SUPPRESSED,
        actionType: 'removeItemMembership',
        attachmentKey,
        collectionKey,
        path: rec.localPath,
        reason: 'last-sync-root-membership-removed',
        message: `Item "${rec.localPath}" lost its last sync-root membership — local file kept, sync paused`,
      });
    }
    return { ok: true };
  });
}

// ─── Fail-closed disk moves (ZW10-MIR-01 / -02, ZW311-DS-02) ───────────────

/**
 * NS_ERROR_FILE_ACCESS_DENIED (2152857621). `nsIFile.renameTo` fails with it
 * when a rename would cross volumes (Unix EXDEV, Windows ERROR_NOT_SAME_DEVICE)
 * — and on a plain permission refusal, which maps to the same code.
 */
const NS_ERROR_FILE_ACCESS_DENIED = 0x80520015;

/**
 * The module's ONLY disk-move primitive. Neither branch ever copies, and
 * nothing is cleaned up or rolled back after a failure:
 *   - a FOLDER (`isDirectory`) moves with ONE atomic `nsIFile.renameTo`
 *     (`_renameDirectory`): the whole tree moves, or nothing does. It never
 *     falls back to a copy — across volumes it fails (`reason:
 *     'cross-volume'`) and the folder stays where it is. `IOUtils.move` is
 *     NOT used for folders: across volumes Gecko copies the tree file by
 *     file, SKIPS every file it fails to copy (disk full, too big for FAT32,
 *     unreadable) while still reporting success, then removes the whole
 *     source (nsLocalFile::MoveToNative → CopyDirectoryTo + Remove(true)) —
 *     files are lost (ZW311-DS-02);
 *   - a single FILE moves with `IOUtils.move(…, {noOverwrite: true})`: across
 *     volumes Gecko copies it, and a failed copy throws with the source kept.
 * The old plugin copy+remove fallback, its overwriting `IOUtils.copy` and its
 * "rollback" `IOUtils.remove(dst, {recursive})` destroyed files and folders
 * this call had never created (a Finder-renamed folder, another item's file);
 * none of that exists any more. Neither primitive refuses an existing
 * destination by itself (`noOverwrite` still moves a source INTO an existing
 * directory; rename(2) replaces an empty directory and Windows passes
 * MOVEFILE_REPLACE_EXISTING), so callers run `_preflightMove` first. On
 * failure the caller warns and returns; nothing else touches the disk.
 *
 * @param {string} srcAbs
 * @param {string} dstAbs
 * @param {{isDirectory?: boolean}} [opts] - `isDirectory`: the source is a folder.
 * @returns {Promise<{ok: true}|{ok: false, reason: 'move-failed'|'cross-volume', error: string}>}
 */
async function _moveNoOverwrite(srcAbs, dstAbs, { isDirectory = false } = {}) {
  if (isDirectory) return _renameDirectory(srcAbs, dstAbs);
  try {
    await IOUtils.move(srcAbs, dstAbs, { noOverwrite: true });
    return { ok: true };
  } catch (e) {
    Zotero.logError(`[WatchFolder] mirrorExecutor: move ${srcAbs} → ${dstAbs} failed (no fallback, nothing removed): ${e?.message ?? e}`);
    return { ok: false, reason: 'move-failed', error: String(e?.message ?? e) };
  }
}

/**
 * Move/rename a FOLDER with one atomic `nsIFile.renameTo(newParent, newName)`
 * (built the way watchFolder.mjs builds an nsIFile). Synchronous — a single
 * rename syscall. On any failure the folder is exactly where it was: no copy,
 * no removal, and no fallback to `IOUtils.move` (not even when XPCOM is
 * unavailable).
 *
 * @returns {{ok: true}|{ok: false, reason: 'move-failed'|'cross-volume', error: string}}
 */
function _renameDirectory(srcAbs, dstAbs) {
  try {
    const parentAbs = PathUtils.parent(dstAbs);
    const leafName = PathUtils.filename(dstAbs);
    if (!parentAbs || !leafName || leafName === '.' || leafName === '..') {
      throw new Error(`invalid destination "${dstAbs}"`);
    }
    const src = _localFile(srcAbs);
    if (typeof src.renameTo !== 'function') throw new Error('nsIFile.renameTo is unavailable');
    src.renameTo(_localFile(parentAbs), leafName);
    return { ok: true };
  } catch (e) {
    const crossVolume = _isRenameRefused(e);
    Zotero.logError(`[WatchFolder] mirrorExecutor: rename ${srcAbs} → ${dstAbs} failed${crossVolume ? ' (would cross volumes, or not permitted)' : ''} — folder left in place, nothing copied or removed: ${e?.message ?? e}`);
    return { ok: false, reason: crossVolume ? 'cross-volume' : 'move-failed', error: String(e?.message ?? e) };
  }
}

/** A local nsIFile for `absPath`. */
function _localFile(absPath) {
  const file = Components.classes['@mozilla.org/file/local;1']
    .createInstance(Components.interfaces.nsIFile);
  file.initWithPath(absPath);
  return file;
}

/**
 * Whether a renameTo failure is Gecko's refusal to rename across volumes
 * (EXDEV / ERROR_NOT_SAME_DEVICE → NS_ERROR_FILE_ACCESS_DENIED; a permission
 * refusal maps to the same code, so the warning names both causes).
 */
function _isRenameRefused(e) {
  if (!e) return false;
  if (typeof e.result === 'number' && (e.result >>> 0) === NS_ERROR_FILE_ACCESS_DENIED) return true;
  if (e.name === 'NS_ERROR_FILE_ACCESS_DENIED') return true;
  return /NS_ERROR_FILE_ACCESS_DENIED|0x80520015|2152857621|EXDEV|cross-device|NOT_SAME_DEVICE/i
    .test(String(e?.message ?? e));
}

/**
 * Read-only existence probes. Only a definite `false` counts as absent; an
 * error counts as present (fail-closed). The sync variant (nsIFile.exists —
 * the same stat IOUtils.exists runs) is for the two-step case rename, which
 * must not yield to the event loop between its steps.
 */
async function _definitelyAbsent(absPath) {
  try { return (await IOUtils.exists(absPath)) === false; } catch (_e) { return false; }
}
function _definitelyAbsentSync(absPath) {
  try { return _localFile(absPath).exists() === false; } catch (_e) { return false; }
}

/**
 * Read-only pre-flight run before every disk move. It calls `IOUtils.exists`
 * (plus, for a letter-case-only difference, `IOUtils.getChildren` on the
 * directories involved), and a move may proceed only on `{ok: true}`:
 *
 *   { ok: true }                                       — source present, destination free
 *   { ok: false, reason: 'destination-inside-source' }
 *   { ok: false, reason: 'already-moved' }             — source gone, destination present; or
 *                                                        case-only names whose on-disk spelling
 *                                                        already is the destination's (Finder echo)
 *   { ok: false, reason: 'case-only-rename' }          — case-only names, the folder still has the
 *                                                        source's spelling: only `_moveFolder`
 *                                                        acts on it (two-step rename); every other
 *                                                        caller refuses
 *   { ok: false, reason: 'source-missing' }            — neither present
 *   { ok: false, reason: 'destination-exists', caseOnly, caseDetail? } — both present
 *   { ok: false, reason: 'io-error', error }           — existence could not be checked
 *
 * An existing destination is always refused, never moved onto: Gecko puts the
 * source INSIDE an existing directory whatever `noOverwrite` says (Zotero's own
 * `Zotero.File.moveDirectory` checks `IOUtils.exists(dest)` first for the same
 * reason), and on a case-insensitive volume (default APFS / NTFS) a case-only
 * rename's destination IS the source. Anything but a definite `false` for the
 * destination counts as present.
 */
async function _preflightMove(srcAbs, dstAbs) {
  if (_isStrictlyInside(dstAbs, srcAbs)) {
    return { ok: false, reason: 'destination-inside-source' };
  }
  let srcExists, dstExists;
  try {
    srcExists = (await IOUtils.exists(srcAbs)) === true;
    dstExists = (await IOUtils.exists(dstAbs)) !== false;
  } catch (e) {
    return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
  }
  if (!srcExists) return { ok: false, reason: dstExists ? 'already-moved' : 'source-missing' };
  if (dstExists) {
    if (srcAbs.toLowerCase() !== dstAbs.toLowerCase()) {
      return { ok: false, reason: 'destination-exists', caseOnly: false };
    }
    // The names differ only in letter case and both "exist": on a
    // case-insensitive disk they are ONE entry. Which spelling is on disk?
    const spelling = await _caseOnlySpelling(srcAbs, dstAbs);
    if (spelling === 'destination') {
      Zotero.debug(`[WatchFolder] mirrorExecutor: "${dstAbs}" already has the new letter case on disk (renamed outside Zotero, e.g. in Finder)`);
      return { ok: false, reason: 'already-moved' };
    }
    if (spelling === 'source') return { ok: false, reason: 'case-only-rename' };
    return { ok: false, reason: 'destination-exists', caseOnly: true, caseDetail: spelling };
  }
  return { ok: true };
}

/**
 * For a source and destination that differ only in letter case, read the
 * ACTUAL on-disk spelling of every differing path segment — read-only, one
 * `IOUtils.getChildren` listing of the directory that holds each segment
 * (Gecko returns each child under its on-disk name). Returns:
 *   'destination' — every differing segment already has the destination's
 *                   spelling (the rename was already made, e.g. in Finder)
 *   'source'      — the final segment still has the source's spelling and any
 *                   other differing (parent) segment has the destination's:
 *                   a genuine case-only rename of this entry
 *   'parent'      — a parent folder still has the source's spelling (its own
 *                   rename is a different move)
 *   'unverified'  — anything else: a listing failed, no or several entries
 *                   match case-insensitively, or a third spelling is on disk
 */
async function _caseOnlySpelling(srcAbs, dstAbs) {
  const diffs = [];
  let s = srcAbs, d = dstAbs, converged = false;
  for (let depth = 0; depth < 256; depth++) {
    const sName = PathUtils.filename(s), dName = PathUtils.filename(d);
    const sParent = PathUtils.parent(s), dParent = PathUtils.parent(d);
    if (sName !== dName) diffs.push({ dir: dParent, srcName: sName, dstName: dName, leaf: depth === 0 });
    if (sParent === dParent) { converged = true; break; }
    if (!sParent || !dParent) break;
    s = sParent; d = dParent;
  }
  if (!converged || diffs.length === 0) return 'unverified';
  let result = 'destination';
  for (const diff of diffs) {
    let names;
    try {
      names = (await IOUtils.getChildren(diff.dir)).map((p) => PathUtils.filename(p));
    } catch (_e) {
      return 'unverified';
    }
    const folded = diff.dstName.toLowerCase();
    const variants = names.filter((n) => typeof n === 'string' && n.toLowerCase() === folded);
    if (variants.length !== 1) return 'unverified';
    if (variants[0] === diff.dstName) continue;
    if (variants[0] !== diff.srcName) return 'unverified';
    if (!diff.leaf) return 'parent';
    result = 'source';
  }
  return result;
}

/**
 * Rename a folder whose new name differs from its old one only in letter case
 * (ZW311-DS-05/F5) — `_moveFolder`'s handling of 'case-only-rename', where the
 * pre-flight saw the folder still carrying the OLD spelling (on this
 * case-insensitive disk source and destination are one entry, so a plain move
 * would be refused). Two atomic renames through a unique temporary sibling,
 * each only onto a name that is definitely free:
 *   1. src → <dir>/<srcName>.wf-case-<timestamp>
 *   2. tmp → dst
 * If step 2 cannot run or fails, the folder is renamed back tmp → src; if even
 * that is impossible it stays — intact — at tmp and an IO_ERROR warning names
 * it. Never copies, never deletes. The sequence is synchronous (nsIFile), so
 * no scan can run between the steps and mistake the temporary name for a
 * Finder rename. Reports its own warnings; tracking is the caller's job (only
 * after `{ok: true}`).
 *
 * @returns {{ok: true}|{ok: false, reason: string, error?: string, tmpPath?: string}}
 */
function _renameFolderCaseOnly(srcAbs, dstAbs, { actionType, collectionKey, fromPath, toPath }) {
  const what = `folder "${fromPath}" → "${toPath}"`;
  const warn = (reason, message) => reportWarning({
    category: WARNING_CATEGORY.IO_ERROR, actionType, collectionKey, path: fromPath, reason, message,
  });
  const dir = PathUtils.parent(dstAbs);
  const tmpAbs = dir ? PathUtils.join(dir, `${PathUtils.filename(srcAbs)}.wf-case-${Date.now()}`) : null;
  if (!tmpAbs || !_definitelyAbsentSync(tmpAbs)) {
    warn('case-rename-no-temp', `Did not rename ${what}: no free temporary name for the two-step letter-case rename. Nothing was changed — retry, or rename it by hand.`);
    return { ok: false, reason: 'case-rename-no-temp' };
  }
  const step1 = _renameDirectory(srcAbs, tmpAbs);
  if (!step1.ok) {
    _reportFailedMove(step1, { actionType, collectionKey, noun: 'folder', path: fromPath, fromPath, toPath });
    return step1;
  }
  // On a case-insensitive disk the destination WAS the source; now it must be free.
  const step2 = _definitelyAbsentSync(dstAbs) ? _renameDirectory(tmpAbs, dstAbs) : null;
  if (step2 && step2.ok) {
    Zotero.debug(`[WatchFolder] mirrorExecutor: ${actionType} ${what}: letter-case rename done via "${PathUtils.filename(tmpAbs)}"`);
    return { ok: true };
  }
  const why = step2
    ? `the second step failed (${step2.error || step2.reason})`
    : `"${PathUtils.filename(dstAbs)}" was still taken after the first step`;
  const reason = step2 ? step2.reason : 'destination-exists';
  // Undo step 1 by renaming back — never a copy or a delete — onto a free name only.
  const back = _definitelyAbsentSync(srcAbs) ? _renameDirectory(tmpAbs, srcAbs) : null;
  if (back && back.ok) {
    warn(reason, `Did not rename ${what}: ${why}. The folder keeps its old name "${PathUtils.filename(srcAbs)}"; nothing else was changed.`);
    return { ok: false, reason, error: step2 ? step2.error : undefined };
  }
  warn('case-rename-incomplete', `Could not finish renaming ${what}: ${why}, and renaming it back failed too. Nothing was lost: the folder is intact but is now named "${PathUtils.filename(tmpAbs)}" (${tmpAbs}) — rename it by hand to "${PathUtils.filename(dstAbs)}".`);
  return { ok: false, reason: 'case-rename-incomplete', tmpPath: tmpAbs, error: (back && back.error) || (step2 && step2.error) || undefined };
}

/**
 * True when `child` lies strictly inside directory `parent`. Compared
 * case-insensitively so a case-variant path still counts on a case-insensitive
 * volume (a false "inside" can only refuse a move, never allow one).
 */
function _isStrictlyInside(child, parent) {
  if (typeof child !== 'string' || typeof parent !== 'string') return false;
  const c = child.toLowerCase();
  const p = parent.toLowerCase().replace(/[\\/]+$/, '');
  return c.startsWith(p + '/') || c.startsWith(p + '\\');
}

/**
 * Mapping ids whose sync-root-relative paths share the mover's watch root: the
 * action's mapping plus the moving record's own (the two differ when an older
 * write re-stamped the record 'legacy').
 */
function _mappingIdsFor(record, payload) {
  const ids = new Set([(payload && payload.mappingId) || LEGACY_MAPPING_ID]);
  if (record) ids.add(record.mappingId || LEGACY_MAPPING_ID);
  return ids;
}

/**
 * First tracked record — other than the mover itself — that already claims a
 * move's destination, or null. A sync-root-relative path only clashes within
 * `mappingIds` (the same relative path under another watch root is a
 * different file); an absolute (legacy-schema) path is one physical location
 * whatever its mapping.
 */
function _trackedClaimant(records, { dstRel, dstAbs, mappingIds, isSelf }) {
  for (const r of records) {
    if (!r || isSelf(r)) continue;
    if (r.localPath === dstAbs) return r;
    if (r.localPath === dstRel && mappingIds.has(r.mappingId || LEGACY_MAPPING_ID)) return r;
  }
  return null;
}

// ─── moveFolder: orphaned destination claimants (ZW311-F4) ─────────────────

/**
 * Collection-record states in which the record mirrors nothing any more
 * (suppressed, detached by the user, parked on a conflict / an unreachable
 * root / a recoverable delete, or missing). Only such a record can be judged
 * orphaned; a live one always blocks.
 */
const DEAD_COLLECTION_STATES = new Set([
  STATE.OUT_OF_SCOPE_SUPPRESSED,
  STATE.USER_DETACHED,
  STATE.CONFLICT_BLOCKED,
  STATE.PAUSED,
  STATE.RECOVERABLE,
  STATE.MISSING,
]);

/** Cap on orphan clean-ups per moveFolder (several stale records may claim one path). */
const MAX_ORPHAN_CLEANUPS = 16;

/**
 * moveFolder's tracked-destination check (ZW10-MIR-02) with orphan clean-up
 * (ZW311-F4). Returns the collection record that still claims the
 * destination — the move must then be refused — or null when none does (any
 * more).
 *
 * A claimant is ORPHANED, and cleaned up instead of blocking, only when ALL
 * hold: it is in a dead state (DEAD_COLLECTION_STATES), its folder (this
 * move's destination) is definitely absent, and its Zotero collection no
 * longer resolves to the destination — the collection is gone (erased or in
 * the trash), or its current disk path is somewhere else. The clean-up is
 * tracking only (no IO):
 *   - collection elsewhere → re-point the record, and every collection/file
 *     record under its folder, to the collection's current path (states and
 *     mapping ids kept) — only onto a path that is definitely absent on disk,
 *     claimed by no other record, and clear of this move's source and
 *     destination;
 *   - collection gone → drop the record, plus each descendant collection
 *     record that is itself dead with its collection gone (Zotero trashes /
 *     erases a collection's subtree with it). File records are left alone.
 * Without the clean-up nothing the UI offers could ever clear such a record,
 * and every later rename onto its old path was refused. Any other case — or
 * any check that cannot be completed — keeps the claimant and refuses,
 * exactly as before.
 *
 * Runs under moveFolder's collection lock. Every async check runs first; the
 * plan is then re-validated against the live store and applied synchronously.
 */
async function _clearFolderDestination({ collectionKey, oldRelativePath, newRelativePath, newAbs, mappingIds, ctx }) {
  let claimant = null;
  for (let round = 0; round <= MAX_ORPHAN_CLEANUPS; round++) {
    claimant = _trackedClaimant(_store.getAllOfType('collection'), {
      dstRel: newRelativePath, dstAbs: newAbs, mappingIds,
      isSelf: (r) => r.zoteroCollectionKey === collectionKey,
    });
    if (!claimant || round === MAX_ORPHAN_CLEANUPS) break;
    const plan = await _planOrphanCleanup(claimant, {
      collectionKey, oldRelativePath, newRelativePath, newAbs, mappingIds, ctx,
    });
    if (!plan || !_applyOrphanCleanup(plan)) break;
    try { await _store.save(); } catch (_e) { /* logged inside save() */ }
  }
  return claimant;
}

/**
 * Decide whether `claimant` is an orphan and how to clean it up (see
 * `_clearFolderDestination`). Read-only. Returns a plan, or null to refuse.
 */
async function _planOrphanCleanup(claimant, { collectionKey, oldRelativePath, newRelativePath, newAbs, mappingIds, ctx }) {
  if (!DEAD_COLLECTION_STATES.has(claimant.state)) return null;
  // The claimant's folder IS this move's destination: it must be definitely absent.
  if (!(await _definitelyAbsent(newAbs))) return null;
  // F2: only a claimant of THIS move's own watch folder can be judged here —
  // folder absence and the collection lookup are checked in this mapping's
  // root/library only. Any other claimant (incl. one mis-stamped by MIR-07)
  // keeps the fail-closed destination-tracked refusal.
  const ownId = (ctx && ctx.id) || LEGACY_MAPPING_ID;
  if ((claimant.mappingId || LEGACY_MAPPING_ID) !== ownId) return null;
  const ownIds = new Set([ownId]);
  const where = await _collectionWhereabouts(claimant.zoteroCollectionKey, ctx);
  if (!where) return null;
  const inFolder = (p, mappingId) => _isUnderFolder(p, mappingId, newRelativePath, newAbs, ownIds);
  const subCollections = _store.getAllOfType('collection').filter((c) => c && c !== claimant
    && c.zoteroCollectionKey !== collectionKey && inFolder(c.localPath, c.mappingId));
  const plan = {
    claimant, claimantPath: claimant.localPath, claimantState: claimant.state,
    subCollections, fromRel: newRelativePath, fromAbs: newAbs,
  };
  if (where.gone) {
    // F4: dropping is tracking-only, so it must not strand file records inside
    // the destination the mover is about to occupy (a same-named file there
    // would read as already tracked and never import) — refuse instead.
    if (_store.getAllOfType('file').some((f) => f && inFolder(f.localPath, f.mappingId))) return null;
    for (const c of subCollections) {
      if (!DEAD_COLLECTION_STATES.has(c.state)) return null;
      const sub = await _collectionWhereabouts(c.zoteroCollectionKey, ctx);
      if (!sub || !sub.gone) return null;
    }
    return { ...plan, kind: 'drop' };
  }
  const toRel = where.rel;
  // Unrepresentable / out of this watch folder's scope / the watch root itself,
  // or still the destination (a live claim): refuse.
  if (typeof toRel !== 'string' || toRel === '' || toRel === newRelativePath) return null;
  if (_pathsOverlap(toRel, newRelativePath) || _pathsOverlap(toRel, oldRelativePath)) return null;
  let toAbs;
  try { toAbs = _absPath(toRel, ctx); } catch (_e) { return null; }
  if (!(await _definitelyAbsent(toAbs))) return null;
  const files = _store.getAllOfType('file');
  const subFiles = files.filter((f) => f && inFolder(f.localPath, f.mappingId));
  const subFileSet = new Set(subFiles);
  const canonicalOnly = files.filter((f) => f && !subFileSet.has(f)
    && f.canonicalLocalPath !== f.localPath && inFolder(f.canonicalLocalPath, f.mappingId));
  // The new path must be unclaimed by every record that is not moving with it.
  const moving = new Set([claimant, ...subCollections, ...subFiles]);
  const others = [..._store.getAllOfType('collection'), ...files].filter((r) => r && !moving.has(r));
  if (others.some((r) => _claimsPath(r, toRel, toAbs, mappingIds))) return null;
  return { ...plan, kind: 'repoint', toRel, toAbs, subFiles, canonicalOnly };
}

/**
 * Apply an orphan clean-up plan — tracking only, synchronously — after
 * re-validating that none of its records changed since it was planned.
 * Returns false (nothing changed) if any did.
 */
function _applyOrphanCleanup(plan) {
  const { claimant, subCollections } = plan;
  const key = claimant.zoteroCollectionKey;
  const live = _store.getCollectionRecord(key);
  if (live !== claimant || live.localPath !== plan.claimantPath || live.state !== plan.claimantState) return false;
  if (subCollections.some((c) => _store.getCollectionRecord(c.zoteroCollectionKey) !== c)) return false;
  if (plan.kind === 'drop') {
    for (const c of subCollections) _store.removeCollectionRecord(c.zoteroCollectionKey);
    _store.removeCollectionRecord(key);
    Zotero.debug(`[WatchFolder] mirrorExecutor: moveFolder: dropped orphaned collection record ${key} at "${plan.claimantPath}" (${plan.claimantState}; collection gone, folder absent)${subCollections.length ? ` and ${subCollections.length} descendant collection record(s)` : ''} — tracking only, no IO`);
    return true;
  }
  const changed = (f) => _store.getByLocalPath(f.localPath, f.mappingId) !== f;
  if (plan.subFiles.some(changed) || plan.canonicalOnly.some(changed)) return false;
  const repoint = (p) => _rewriteUnderFolder(p, plan.fromRel, plan.fromAbs, plan.toRel, plan.toAbs);
  _store.add(createCollectionRecord({ ...claimant, localPath: repoint(claimant.localPath) }));
  for (const c of subCollections) {
    _store.add(createCollectionRecord({ ...c, localPath: repoint(c.localPath) }));
  }
  for (const f of plan.subFiles) {
    _store.remove(f.localPath, f.mappingId); // localPath is the Map key: re-key
    _store.add(createFileRecord({
      ...f,
      localPath: repoint(f.localPath),
      canonicalLocalPath: repoint(f.canonicalLocalPath),
    }));
  }
  for (const f of plan.canonicalOnly) {
    _store.update(f.localPath, { canonicalLocalPath: repoint(f.canonicalLocalPath) }, f.mappingId);
  }
  Zotero.debug(`[WatchFolder] mirrorExecutor: moveFolder: re-pointed orphaned collection record ${key} "${plan.claimantPath}" → "${plan.toRel}" (${plan.claimantState}; folder absent, collection now there) with ${subCollections.length} collection + ${plan.subFiles.length} file record(s) under it — tracking only, no IO`);
  return true;
}

/**
 * Where a collection is now, for the orphan check: `{gone: true}` when it is
 * erased or in the trash, `{gone: false, rel}` with its current disk-relative
 * path (null when out of this watch folder's scope) otherwise, or null when it
 * cannot be determined (which refuses).
 */
async function _collectionWhereabouts(key, ctx) {
  if (!key) return null;
  try {
    const syncRoot = await resolveSyncRoot(ctx);
    if (!syncRoot) return null;
    const coll = await Zotero.Collections.getByLibraryAndKeyAsync(syncRoot.libraryID, key);
    if (!coll || coll.deleted) return { gone: true };
    return { gone: false, rel: await collectionKeyToDiskRelativePath(key, ctx) };
  } catch (_e) {
    return null;
  }
}

/** `p` lies strictly under the folder `rel` (relative, within `mappingIds`) / `abs` (absolute). */
function _isUnderFolder(p, mappingId, rel, abs, mappingIds) {
  if (typeof p !== 'string' || p === '') return false;
  if (p.startsWith(abs + '/') || p.startsWith(abs + '\\')) return true;
  return p.startsWith(rel + '/') && mappingIds.has(mappingId || LEGACY_MAPPING_ID);
}

/** Record `r` claims `rel` / `abs` or anything under it (case-insensitive: errs towards "claimed"). */
function _claimsPath(r, rel, abs, mappingIds) {
  const p = typeof r.localPath === 'string' ? r.localPath.toLowerCase() : '';
  if (!p) return false;
  const a = abs.toLowerCase();
  if (p === a || p.startsWith(a + '/') || p.startsWith(a + '\\')) return true;
  if (!mappingIds.has(r.mappingId || LEGACY_MAPPING_ID)) return false;
  const l = rel.toLowerCase();
  return p === l || p.startsWith(l + '/');
}

/** Two relative paths are equal or one contains the other (case-insensitive). */
function _pathsOverlap(a, b) {
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

/** Re-prefix `p` from the folder `fromRel`/`fromAbs` to `toRel`/`toAbs`, keeping its relative/absolute form. */
function _rewriteUnderFolder(p, fromRel, fromAbs, toRel, toAbs) {
  if (typeof p !== 'string' || !p) return p;
  if (p === fromRel) return toRel;
  if (p === fromAbs) return toAbs;
  if (p.startsWith(fromRel + '/')) return toRel + p.slice(fromRel.length);
  if (p.startsWith(fromAbs + '/') || p.startsWith(fromAbs + '\\')) return toAbs + p.slice(fromAbs.length);
  return p;
}

// ─── Refusal / failure reporting ───────────────────────────────────────────

/**
 * Surface a refused move (a `_preflightMove` refusal or `destination-tracked`)
 * and return the refusal unchanged. Every refusal leaves the disk and the
 * tracking store exactly as they were. `already-moved` is only debug-logged: it
 * is the normal echo of a move that already happened on disk, not a problem.
 */
function _reportRefusedMove(result, { actionType, collectionKey, attachmentKey, noun, fromPath, toPath }) {
  const what = `${noun} "${fromPath}" → "${toPath}"`;
  const warn = (category, message) => reportWarning({
    category, actionType, collectionKey, attachmentKey, path: fromPath, reason: result.reason, message,
  });
  switch (result.reason) {
    case 'already-moved':
      Zotero.debug(`[WatchFolder] mirrorExecutor: ${actionType} ${what}: already moved on disk (source gone or already renamed, destination present); no IO, tracking unchanged`);
      break;
    case 'source-missing':
      warn(WARNING_CATEGORY.MISSING_FILE, `Cannot move ${what}: neither exists on disk. Nothing was changed.`);
      break;
    case 'destination-exists':
      warn(WARNING_CATEGORY.CONFLICT_BLOCKED, result.caseOnly
        ? _caseOnlyRefusalMessage(what, noun, result.caseDetail)
        : `Refused to move ${what}: the destination already exists on disk. Nothing was moved or overwritten — rename or move one of them, then retry.`);
      break;
    case 'destination-tracked':
      warn(WARNING_CATEGORY.CONFLICT_BLOCKED, `Refused to move ${what}: the destination is still tracked for another ${noun === 'folder' ? 'collection' : 'attachment'}${result.claimedBy ? ` (${result.claimedBy})` : ''}. Nothing was moved — resolve that entry first.`);
      break;
    case 'destination-inside-source':
      warn(WARNING_CATEGORY.CONFLICT_BLOCKED, `Refused to move ${what}: the destination is inside the ${noun} being moved.`);
      break;
    default:
      warn(WARNING_CATEGORY.IO_ERROR, `Cannot move ${what}: could not check the paths on disk (${result.error || result.reason}). Nothing was changed.`);
  }
  return result;
}

/** Warning text for a refused move whose names differ only in letter case. */
function _caseOnlyRefusalMessage(what, noun, caseDetail) {
  const sameEntry = `the names differ only in letter case, and a case-insensitive disk treats them as one ${noun}`;
  if (caseDetail === 'file') {
    return `Did not move ${what}: ${sameEntry}; letter-case-only renames of files are not mirrored. Nothing was changed — rename it by hand if needed.`;
  }
  if (caseDetail === 'parent') {
    return `Did not move ${what}: the paths differ only in the letter case of a parent folder, which still has its old spelling on disk. Nothing was changed — rename that parent folder by hand if needed.`;
  }
  return `Did not move ${what}: ${sameEntry}, and the spelling on disk could not be confirmed. Nothing was changed — rename it by hand if needed.`;
}

/**
 * IO_ERROR warning for a move that was attempted and failed (`_moveNoOverwrite`
 * / `_renameDirectory`). Nothing was copied or removed in either case; a
 * cross-volume folder move says so explicitly.
 */
function _reportFailedMove(result, { actionType, collectionKey, attachmentKey, noun, path, fromPath, toPath, toPluginTrash = false }) {
  let message;
  if (result.reason === 'cross-volume') {
    message = toPluginTrash
      ? `Did not move ${noun} "${fromPath}" to plugin trash: it was left in place because the move would have to cross drives (or the system refused the rename). Folders are only ever renamed in one step, never copied — nothing was copied or deleted. Move or delete it by hand if needed.`
      : `Did not move ${noun} "${fromPath}" → "${toPath}": it was left in place because the move would have to cross drives (or the system refused the rename). Folders are only ever renamed in one step, never copied — nothing was copied or deleted. Move it by hand if needed.`;
  } else {
    message = toPluginTrash
      ? `Failed to move ${noun} "${fromPath}" to plugin trash: ${result.error || result.reason}`
      : `Failed to move "${fromPath}" → "${toPath}": ${result.error || result.reason}`;
  }
  reportWarning({
    category: WARNING_CATEGORY.IO_ERROR, actionType, collectionKey, attachmentKey, path, reason: result.reason, message,
  });
}
