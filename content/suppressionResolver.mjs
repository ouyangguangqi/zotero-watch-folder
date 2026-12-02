/**
 * Suppression Resolver — v2.1 Phase B.
 *
 * When a Zotero item loses its last sync-root membership, the executor
 * flips its FileRecord state to OUT_OF_SCOPE_SUPPRESSED and the local
 * file is left in place. This module implements the four user-facing
 * resolutions per spec §"Suppression rule to prevent re-import loops":
 *
 *   REINSTATE     — Re-add to Zotero sync root
 *   KEEP_LOCAL    — Keep local file but stop syncing it
 *   TRASH         — Move local file to OS trash (only where the platform
 *                   has one — no supported Zotero does; see
 *                   `isOSTrashAvailable`. Otherwise the file is KEPT.)
 *   MOVE_OUTSIDE  — Move local file outside the watch folder
 *
 * `resolve(record, action, opts)` is the single entry point for files.
 * `resolveCollection(record, action, opts)` is the entry point for
 * suppressed CollectionRecords (folder-side analogue of the file flow).
 * `resolveConflict(record, action, opts)` resolves CONFLICT_BLOCKED
 * FileRecords flagged by the move/delete conflict gate.
 *
 * Internal handlers receive a `ctx` object so the resolver can be
 * unit-tested with stubs in place of the live tracking store / Zotero /
 * IOUtils.
 *
 * Every record is resolved against its OWN watch folder (3.1.1, ZW311-DS-04):
 * the root, sync root and tracking-store key all come from the record's
 * `mappingId` (see `_mappingForRecord`), never from the legacy `sourcePath`
 * scalar, which is stale in the folder-list model. An unresolvable mapping
 * refuses every disk/Zotero action with `no-watch-root`.
 *
 * Disk moves are fail-closed (3.1.1): a read-only existence pre-check first,
 * then a FILE moves with one `IOUtils.move(…, {noOverwrite: true})` and a
 * FOLDER with one atomic `nsIFile.renameTo` (`_renameDirNoCopy`, ZW311-DS-02)
 * — never IOUtils.move for a directory, never a copy fallback, never a
 * cleanup/rollback delete.
 *
 * Every handler that mutates the tracking store wraps the mutation in
 * a rollback guard: the pre-mutation snapshot is captured first, the
 * store is mutated, and `store.save()` is awaited. If the save throws,
 * the in-memory snapshot is restored so a restart re-reads a state
 * consistent with what was last persisted (see `_saveWithRollback`).
 *
 * @module suppressionResolver
 */

import {
  getTrackingStore,
  createTombstoneRecord,
  STATE,
} from './trackingStore.mjs';
import { resolveSyncRoot, relativePathToCollection } from './canonicalPath.mjs';
import { getFileHash } from './utils.mjs';
import { report as reportWarning, WARNING_CATEGORY } from './warningSink.mjs';
import {
  getMappingById,
  getActiveMappings,
  isMultiMappingActive,
  LEGACY_MAPPING_ID,
} from './mappings.mjs';

const TRASH_DIRNAME = '.zotero-watch-trash';

// Shown when a TRASH resolution is requested on a platform without an
// OS-trash API (all supported Zotero versions — see isOSTrashAvailable).
const OS_TRASH_UNAVAILABLE_MSG = 'This version of Zotero cannot move files or '
  + 'folders to the system trash, so nothing was moved or deleted. Use "Move '
  + 'outside watch folder", or delete it yourself.';

// ZW311-DS-04: the record's watch folder (mapping) cannot be resolved.
const NO_WATCH_ROOT_MSG = 'The watch folder this item belongs to is no longer '
  + 'set up (or could not be determined), so nothing was moved or changed.';

// ZW311-DS-01: "Discard local edit" on a linked attachment. Zotero's file IS
// the watch-folder file, so "restore from Zotero" would copy it onto itself.
const LINKED_FILE_DISCARD_MSG = 'This PDF is a linked file: the copy in your '
  + 'watch folder is the only copy, so there is no separate Zotero copy to '
  + 'restore it from. Nothing was changed. Use "Re-stamp baseline" to keep your '
  + 'edit, or "Pause syncing this file".';

// ZW311-DS-01: the attachment path and the watch-folder path (may) name one file.
const SAME_FILE_DISCARD_MSG = 'Zotero\'s copy of this attachment is (or may be) '
  + 'the same file as the one in your watch folder, so restoring one from the '
  + 'other would erase it. Nothing was changed.';

// NS_ERROR_FILE_ACCESS_DENIED (2152857621). nsIFile.renameTo reports a
// cross-volume rename with it (Unix EXDEV, Windows ERROR_NOT_SAME_DEVICE) —
// and a plain permission refusal too.
const NS_ERROR_FILE_ACCESS_DENIED = 0x80520015;

export const RESOLUTION_ACTION = Object.freeze({
  REINSTATE: 'reinstate',
  KEEP_LOCAL: 'keep-local',
  TRASH: 'trash',
  MOVE_OUTSIDE: 'move-outside',
});

export const COLLECTION_RESOLUTION_ACTION = Object.freeze({
  REINSTATE: 'reinstate-collection',
  KEEP_LOCAL: 'keep-local-collection',
  TRASH: 'trash-collection',
  MOVE_OUTSIDE: 'move-outside-collection',
});

export const CONFLICT_RESOLUTION_ACTION = Object.freeze({
  RESTAMP_BASELINE: 'restamp-baseline',
  DISCARD_LOCAL: 'discard-local',
  PAUSE_SYNC: 'pause-sync',
});

/**
 * List all currently suppressed FileRecords (state ===
 * OUT_OF_SCOPE_SUPPRESSED). Defaults to the singleton tracking store.
 * @param {object} [store]
 * @returns {Array}
 */
export function listSuppressed(store) {
  const s = store || getTrackingStore();
  if (!s || typeof s.getSuppressedFiles !== 'function') return [];
  // The store throws if init() hasn't been called yet; tolerate that
  // gracefully so prefs-pane UI doesn't blow up on early load.
  try { return s.getSuppressedFiles(); }
  catch (_e) { return []; }
}

/**
 * List all currently suppressed CollectionRecords. Mode 2 flips folder
 * records to OUT_OF_SCOPE_SUPPRESSED on Zotero-side delete; the prefs
 * UI uses this together with `resolveCollection` to surface them for
 * the user to act on.
 * @param {object} [store]
 * @returns {Array}
 */
export function listSuppressedCollections(store) {
  const s = store || getTrackingStore();
  if (!s || typeof s.getSuppressedCollections !== 'function') return [];
  try { return s.getSuppressedCollections(); }
  catch (_e) { return []; }
}

/**
 * List all FileRecords currently flagged CONFLICT_BLOCKED — files
 * whose conflict gate refused a move/delete because of local hash
 * drift. The prefs UI uses this together with `resolveConflict` to
 * surface them for the user to act on.
 * @param {object} [store]
 * @returns {Array}
 */
/**
 * Enumerate top-level directories inside the plugin trash
 * (`<watchRoot>/.zotero-watch-trash/`). These come from
 * `mirrorExecutor._deleteFolder` Mode 3 moves: when Zotero deletes a
 * tracked collection, the local folder lands here so the user can
 * restore it via the prefs pane.
 *
 * The original folder name may have been suffixed with a millisecond
 * timestamp on collision (e.g. `Methods.1779671312304`). The returned
 * `originalName` strips that suffix back to the user-meaningful name;
 * `name` is the on-disk name in plugin trash (the source-of-truth for
 * the restore move).
 *
 * Lists the plugin trash of EVERY active watch folder (ZW311-DS-04) — the
 * one synthesized legacy root on a single-root install, each listed folder
 * in the folder-list model (an empty list lists nothing; the stale
 * `sourcePath` scalar is never consulted there). Each entry carries the
 * `mappingId` + `watchRoot` it was found under; `restoreTrashedFolder`
 * resolves the destination from `mappingId`.
 *
 * @param {Object} [opts]
 * @param {string} [opts.watchRoot] - Test seam: list only this root (entries
 *   then carry no `mappingId`).
 * @returns {Promise<Array<{name: string, originalName: string, fullPath: string, mappingId?: string, watchRoot: string}>>}
 */
export async function listTrashedFolders(opts = {}) {
  const roots = _trashListingRoots(opts);
  const out = [];
  for (const { watchRoot, mappingId } of roots) {
    for (const entry of await _listTrashedFoldersIn(watchRoot)) {
      out.push({ ...entry, mappingId, watchRoot });
    }
  }
  // Newest-first ordering is friendliest in the UI.
  out.sort((a, b) => b.name.localeCompare(a.name));
  return out;
}

/**
 * The watch roots whose plugin trash `listTrashedFolders` enumerates: the
 * explicit `opts.watchRoot` (test seam), else every active mapping's root
 * (deduped). Never throws.
 * @returns {Array<{watchRoot: string, mappingId: (string|undefined)}>}
 */
function _trashListingRoots(opts) {
  if (opts && opts.watchRoot !== undefined && opts.watchRoot !== null) {
    return opts.watchRoot ? [{ watchRoot: opts.watchRoot, mappingId: undefined }] : [];
  }
  let active = [];
  try { active = getActiveMappings() || []; } catch (_e) { active = []; }
  const seen = new Set();
  const roots = [];
  for (const m of active) {
    if (!m || typeof m.sourcePath !== 'string' || !m.sourcePath || seen.has(m.sourcePath)) continue;
    seen.add(m.sourcePath);
    roots.push({ watchRoot: m.sourcePath, mappingId: m.id || LEGACY_MAPPING_ID });
  }
  return roots;
}

async function _listTrashedFoldersIn(watchRoot) {
  if (!watchRoot) return [];
  const trashAbs = PathUtils.join(watchRoot, TRASH_DIRNAME);
  let exists = false;
  try { exists = await IOUtils.exists(trashAbs); }
  catch (_e) { return []; }
  if (!exists) return [];
  let children = [];
  try { children = (await IOUtils.getChildren(trashAbs)) || []; }
  catch (_e) { return []; }
  const out = [];
  for (const child of children) {
    let info;
    try { info = await IOUtils.stat(child); }
    catch (_e) { continue; }
    if (info?.type !== 'directory') continue;
    const name = PathUtils.filename(child);
    if (!name) continue;
    // Strip a trailing `.<ms-timestamp>` collision suffix when present.
    // mirrorExecutor uses Date.now() (10+ digits, no extension) for dir
    // collisions, so the stripped name is the original collection name.
    const m = name.match(/^(.+)\.(\d{10,})$/);
    const originalName = m ? m[1] : name;
    out.push({ name, originalName, fullPath: child });
  }
  return out;
}

/**
 * Restore a folder out of plugin trash. Moves the directory back to
 * `<watchRoot>/<originalName>` (RST.6 collision: appends
 * `.restored.<timestamp>` to the dir name when the target is occupied)
 * and re-creates the Zotero collection chain via
 * `relativePathToCollection({createIfMissing: true})`. The next scan
 * cycle picks up the contained files and imports them into the
 * recreated collection.
 *
 * The watch root (and the collection target) is the entry's OWN mapping
 * (`entry.mappingId`, as tagged by `listTrashedFolders`; absent = the legacy
 * mapping) — `no-watch-root` when it cannot be resolved (ZW311-DS-04). The
 * move is ONE atomic rename (`_renameDirNoCopy`, ZW311-DS-02).
 *
 * Returns `{ok: true, restoredTo}` on success or `{ok: false, reason, error?}`
 * otherwise (`destination-exists` / `cross-volume` / `io-error` leave the
 * folder in plugin trash: nothing is copied, overwritten or removed). Does NOT
 * re-link previously-deleted Zotero attachments — folder deletes drop
 * tracking + don't tombstone (per spec, collection removal is a scope
 * change). Re-import happens via the normal scanner.
 *
 * @param {{name: string, originalName?: string, mappingId?: string}} entry
 *   `name` is the on-disk name inside plugin trash; `originalName`
 *   (optional) is the user-meaningful name to restore to. When omitted,
 *   the timestamp-suffix-stripped form of `name` is used.
 * @param {Object} [opts]
 * @param {string} [opts.watchRoot] - Test seam: override the watch root.
 */
export async function restoreTrashedFolder(entry, opts = {}) {
  if (!entry || typeof entry.name !== 'string' || !entry.name) {
    return { ok: false, reason: 'invalid-entry' };
  }
  const mapping = _mappingForRecord(entry);
  const watchRoot = opts.watchRoot ?? mapping?.sourcePath;
  if (!watchRoot) return { ok: false, reason: 'no-watch-root', error: NO_WATCH_ROOT_MSG };

  const srcAbs = PathUtils.join(watchRoot, TRASH_DIRNAME, entry.name);
  if (!(await IOUtils.exists(srcAbs).catch(() => false))) {
    return { ok: false, reason: 'trash-source-missing' };
  }
  const stripped = entry.originalName
    || (entry.name.match(/^(.+)\.(\d{10,})$/)?.[1])
    || entry.name;
  let dstRel = stripped;
  let dstAbs = PathUtils.join(watchRoot, dstRel);

  // RST.6 collision: existing local file/dir at the target → suffix. An
  // exists() error counts as occupied (fail-closed).
  if (await IOUtils.exists(dstAbs).catch(() => true)) {
    const stamp = Date.now();
    dstRel = `${stripped}.restored.${stamp}`;
    dstAbs = PathUtils.join(watchRoot, dstRel);
    // Suffixed target occupied too (or unknowable) → refuse, folder stays in
    // plugin trash. Never move onto/into an existing path.
    if (await IOUtils.exists(dstAbs).catch(() => true)) {
      return { ok: false, reason: 'destination-exists', error: `"${stripped}" is occupied (or could not be checked); the folder was left in the plugin trash` };
    }
  }

  // ONE atomic rename — never IOUtils.move for a folder (its cross-volume
  // fallback copies what it can, skips the rest, then deletes the source).
  // The folder stays in plugin trash on any failure; nothing is copied or
  // removed (the old fallback's rollback recursively removed dstAbs — a
  // directory this call may never have created).
  try {
    _renameDirNoCopy(srcAbs, dstAbs);
  } catch (moveErr) {
    if (_isRenameRefusedError(moveErr)) {
      return { ok: false, reason: 'cross-volume', error: _crossVolumeMsg(srcAbs, dstAbs, 'in the plugin trash') };
    }
    return { ok: false, reason: 'io-error', error: String(moveErr?.message ?? moveErr) };
  }

  // Re-create the Zotero collection chain under the entry's own target. The
  // next scan cycle picks up the files inside and imports them. Best-effort:
  // a failure here doesn't roll back the disk move (the user can still
  // see the folder + work with it manually).
  try {
    const coll = await relativePathToCollection(dstRel, { createIfMissing: true }, mapping || undefined);
    if (!coll) {
      // CP-AMB-01: nothing resolved or created (e.g. the name matches several
      // collections differing only in letter case) — say so instead of a
      // silent success; files in the folder would otherwise never import.
      return { ok: true, restoredTo: dstRel, warning: 'collection-unresolved: no single Zotero collection matches this folder name (e.g. several differ only in letter case) — rename one' };
    }
  } catch (e) {
    return { ok: true, restoredTo: dstRel, warning: `collection-recreate-failed: ${e?.message ?? e}` };
  }
  return { ok: true, restoredTo: dstRel };
}

export function listConflicted(store) {
  const s = store || getTrackingStore();
  if (!s || typeof s.getConflictedFiles !== 'function') return [];
  try { return s.getConflictedFiles(); }
  catch (_e) { return []; }
}

/**
 * List all FileRecords currently flagged MISSING — local files that
 * disappeared from disk under Mode 1 / Mode 2, where the deletion is
 * deliberately NOT propagated to Zotero. The prefs UI uses this
 * together with `stopTrackingMissing` to surface them and let the user
 * stop tracking the gone-from-disk file. Defaults to the singleton
 * tracking store.
 * @param {object} [store]
 * @returns {Array}
 */
export function listMissing(store) {
  const s = store || getTrackingStore();
  if (!s || typeof s.getMissingFiles !== 'function') return [];
  // The store throws if init() hasn't been called yet; tolerate that
  // gracefully so the prefs-pane UI doesn't blow up on early load.
  try { return s.getMissingFiles(); }
  catch (_e) { return []; }
}

/**
 * Stop tracking a MISSING file — TRACKING-ONLY.
 *
 * Removes ONLY the plugin's tracking record for the given localPath and
 * persists the store (with snapshot + rollback on a save() failure, per
 * the resolver contract). It NEVER touches the Zotero item: no trash, no
 * erase, no detach, no tombstone. This upholds the Mode 1 / Mode 2
 * no-delete contract — the file is already gone from disk, so the only
 * thing to clean up is the now-dangling tracking entry; the Zotero
 * attachment is intentionally preserved for the user to keep or remove
 * themselves.
 *
 * Because no tombstone is written, the Zotero attachment is NOT made
 * re-linkable by hash — this is a forget, not a soft-delete.
 *
 * @param {string} localPath - localPath of the MISSING FileRecord.
 * @param {object} [opts]
 * @param {object} [opts.store] - Test seam: override the singleton store.
 * @param {string} [opts.mappingId] - The record's watch folder (default
 *   'legacy'). Two watch folders can track the same relative path; without
 *   it the 'legacy' record would be forgotten instead (ZW311-DS-04).
 * @returns {Promise<{ok: boolean, reason?: string, error?: string}>}
 */
export async function stopTrackingMissing(localPath, opts = {}) {
  if (typeof localPath !== 'string' || !localPath) {
    return { ok: false, reason: 'invalid-path' };
  }
  const store = opts.store || getTrackingStore();
  if (!store) return { ok: false, reason: 'no-store' };
  const mappingId = _recordMappingId(opts);

  let record;
  try { record = store.getByLocalPath(localPath, mappingId); }
  catch (_e) { record = null; }
  if (!record || record.type !== 'file') {
    return { ok: false, reason: 'invalid-record' };
  }
  if (record.state !== STATE.MISSING) {
    return { ok: false, reason: 'not-missing' };
  }

  // Snapshot first so a failed save() can be rolled back, leaving the
  // record exactly as it was. TRACKING-ONLY: store.remove() drops the
  // tracking entry; there is no Zotero item delete/trash/erase here.
  const snapshot = _snapshotFileRecord(record);
  store.remove(localPath, mappingId);
  try {
    await store.save();
  } catch (saveErr) {
    store.add({ ...snapshot });
    _reportSaveFailure(saveErr, record);
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
  return { ok: true };
}

/**
 * Apply a resolution action to a suppressed FileRecord.
 *
 * @param {object} record - FileRecord with state===OUT_OF_SCOPE_SUPPRESSED.
 * @param {string} action - One of RESOLUTION_ACTION.*
 * @param {object} [opts]
 * @param {string} [opts.targetDir] - Required for MOVE_OUTSIDE.
 * @param {object} [opts.store] - Test seam: override the singleton store.
 * @param {object} [opts.syncRoot] - Test seam: override sync-root info.
 * @param {string} [opts.watchRoot] - Test seam: override the record's watch root.
 * @returns {Promise<{ok: boolean, reason?: string, error?: string}>}
 */
export async function resolve(record, action, opts = {}) {
  if (!record || typeof record !== 'object' || record.type !== 'file') {
    return { ok: false, reason: 'invalid-record' };
  }
  const store = opts.store || getTrackingStore();
  if (!store) return { ok: false, reason: 'no-store' };

  // ZW311-DS-04: the record's OWN watch folder — never the sourcePath scalar.
  const mapping = _mappingForRecord(record);
  const watchRoot = opts.watchRoot ?? mapping?.sourcePath;
  if (!watchRoot && action !== RESOLUTION_ACTION.REINSTATE
                 && action !== RESOLUTION_ACTION.KEEP_LOCAL) {
    // REINSTATE and KEEP_LOCAL do no disk IO, so they don't need the watch
    // root (KEEP_LOCAL only re-states the record) — otherwise a record whose
    // mapping is gone could never be dismissed (SR-KEEP-01).
    return _noWatchRoot();
  }

  let syncRoot = opts.syncRoot;
  if (typeof syncRoot === 'undefined' && action === RESOLUTION_ACTION.REINSTATE) {
    // REINSTATE mutates Zotero under the record's own target: an unresolvable
    // mapping must not fall back to the legacy sync-root scalars.
    if (!mapping) return _noWatchRoot();
    try { syncRoot = await resolveSyncRoot(mapping); }
    catch (e) { return { ok: false, reason: 'sync-root-error', error: String(e?.message ?? e) }; }
    if (!syncRoot) return { ok: false, reason: 'no-sync-root' };
  }

  const ctx = { store, watchRoot, syncRoot, mapping, opts };
  switch (action) {
    case RESOLUTION_ACTION.REINSTATE:    return _reinstate(record, ctx);
    case RESOLUTION_ACTION.KEEP_LOCAL:   return _keepLocal(record, ctx);
    case RESOLUTION_ACTION.TRASH:        return _trash(record, ctx);
    case RESOLUTION_ACTION.MOVE_OUTSIDE: return _moveOutside(record, ctx);
    default: return { ok: false, reason: 'unknown-action' };
  }
}

/**
 * Apply a resolution action to a suppressed CollectionRecord
 * (state===OUT_OF_SCOPE_SUPPRESSED).
 *
 * @param {object} record - CollectionRecord with state===OUT_OF_SCOPE_SUPPRESSED.
 * @param {string} action - One of COLLECTION_RESOLUTION_ACTION.*
 * @param {object} [opts]
 * @param {string} [opts.targetDir] - Required for MOVE_OUTSIDE.
 * @param {object} [opts.store] - Test seam: override the singleton store.
 * @param {object} [opts.syncRoot] - Test seam: override sync-root info.
 * @param {string} [opts.watchRoot] - Test seam: override the watch root path.
 * @returns {Promise<{ok: boolean, reason?: string, error?: string}>}
 */
export async function resolveCollection(record, action, opts = {}) {
  if (!record || typeof record !== 'object' || record.type !== 'collection') {
    return { ok: false, reason: 'invalid-record' };
  }
  const store = opts.store || getTrackingStore();
  if (!store) return { ok: false, reason: 'no-store' };

  // ZW311-DS-04: the record's OWN watch folder — never the sourcePath scalar.
  const mapping = _mappingForRecord(record);
  const watchRoot = opts.watchRoot ?? mapping?.sourcePath;
  if (!watchRoot && action !== COLLECTION_RESOLUTION_ACTION.REINSTATE
                 && action !== COLLECTION_RESOLUTION_ACTION.KEEP_LOCAL) {
    return _noWatchRoot();
  }

  let syncRoot = opts.syncRoot;
  if (typeof syncRoot === 'undefined' && action === COLLECTION_RESOLUTION_ACTION.REINSTATE) {
    if (!mapping) return _noWatchRoot();
    try { syncRoot = await resolveSyncRoot(mapping); }
    catch (e) { return { ok: false, reason: 'sync-root-error', error: String(e?.message ?? e) }; }
    if (!syncRoot) return { ok: false, reason: 'no-sync-root' };
  }

  const ctx = { store, watchRoot, syncRoot, mapping, opts };
  switch (action) {
    case COLLECTION_RESOLUTION_ACTION.REINSTATE:    return _reinstateCollection(record, ctx);
    case COLLECTION_RESOLUTION_ACTION.KEEP_LOCAL:   return _keepLocalCollection(record, ctx);
    case COLLECTION_RESOLUTION_ACTION.TRASH:        return _trashCollection(record, ctx);
    case COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE: return _moveOutsideCollection(record, ctx);
    default: return { ok: false, reason: 'unknown-action' };
  }
}

/**
 * Apply a resolution action to a CONFLICT_BLOCKED FileRecord. The
 * conflict gate (mirrorExecutor.canSafelyMove) flips records to this
 * state when a move/delete would touch a file whose disk content has
 * drifted from `lastSyncedHash`.
 *
 * @param {object} record - FileRecord with state===CONFLICT_BLOCKED.
 * @param {string} action - One of CONFLICT_RESOLUTION_ACTION.*
 * @param {object} [opts]
 * @param {object} [opts.store] - Test seam.
 * @param {object} [opts.syncRoot] - Test seam.
 * @param {string} [opts.watchRoot] - Test seam.
 * @returns {Promise<{ok: boolean, reason?: string, error?: string}>}
 */
export async function resolveConflict(record, action, opts = {}) {
  if (!record || typeof record !== 'object' || record.type !== 'file') {
    return { ok: false, reason: 'invalid-record' };
  }
  const store = opts.store || getTrackingStore();
  if (!store) return { ok: false, reason: 'no-store' };

  // ZW311-DS-04: the record's OWN watch folder — never the sourcePath scalar.
  const mapping = _mappingForRecord(record);
  const watchRoot = opts.watchRoot ?? mapping?.sourcePath;
  if (!watchRoot && action !== CONFLICT_RESOLUTION_ACTION.PAUSE_SYNC) {
    return _noWatchRoot();
  }

  let syncRoot = opts.syncRoot;
  if (typeof syncRoot === 'undefined' && action === CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL) {
    if (!mapping) return _noWatchRoot();
    try { syncRoot = await resolveSyncRoot(mapping); }
    catch (e) { return { ok: false, reason: 'sync-root-error', error: String(e?.message ?? e) }; }
    if (!syncRoot) return { ok: false, reason: 'no-sync-root' };
  }

  const ctx = { store, watchRoot, syncRoot, mapping, opts };
  switch (action) {
    case CONFLICT_RESOLUTION_ACTION.RESTAMP_BASELINE: return _restampBaseline(record, ctx);
    case CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL:    return _discardLocal(record, ctx);
    case CONFLICT_RESOLUTION_ACTION.PAUSE_SYNC:       return _pauseSyncFile(record, ctx);
    default: return { ok: false, reason: 'unknown-action' };
  }
}

/**
 * The absolute watch folder a tracking record (or plugin-trash entry) belongs
 * to — the root every resolution of it acts under — or `null` when its
 * mapping cannot be resolved (ZW311-DS-04; see `_mappingForRecord`). Used by
 * the prefs pane to show which watch folder an item lives in. Never throws.
 *
 * @param {{mappingId?: string}} record
 * @returns {string|null}
 */
export function watchRootForRecord(record) {
  const mapping = _mappingForRecord(record);
  return (mapping && mapping.sourcePath) || null;
}

/**
 * Whether "Discard local edit (restore from Zotero)" can be offered for a
 * CONFLICT_BLOCKED FileRecord (ZW311-DS-01). `false` for a linked-file
 * attachment (the watch-folder file IS Zotero's only copy — "restoring" it
 * would copy the file onto itself and truncate it) and whenever that cannot
 * be ruled out: unresolvable mapping / sync root / attachment, or any error.
 * The prefs pane hides the choice when false; `_discardLocal` re-checks at
 * action time regardless. Read-only.
 *
 * @param {object} record - FileRecord.
 * @param {object} [opts]
 * @param {object} [opts.syncRoot] - Test seam: override sync-root info.
 * @returns {Promise<boolean>}
 */
export async function canDiscardLocal(record, opts = {}) {
  try {
    if (!record || typeof record !== 'object' || record.type !== 'file' || !record.zoteroAttachmentKey) {
      return false;
    }
    let syncRoot = opts.syncRoot;
    if (typeof syncRoot === 'undefined') {
      const mapping = _mappingForRecord(record);
      if (!mapping) return false;
      syncRoot = await resolveSyncRoot(mapping);
    }
    if (!syncRoot) return false;
    const attachment = await Zotero.Items.getByLibraryAndKeyAsync(syncRoot.libraryID, record.zoteroAttachmentKey);
    if (!attachment) return false;
    return !_isLinkedFileAttachment(attachment);
  } catch (_e) {
    return false;
  }
}

// ─── File-record resolution handlers ───────────────────────────────────────

async function _reinstate(record, ctx) {
  const { store, syncRoot } = ctx;
  if (!record.zoteroAttachmentKey) return { ok: false, reason: 'no-attachment-key' };
  const libraryID = syncRoot.libraryID;

  let attachment;
  try {
    attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, record.zoteroAttachmentKey);
  } catch (e) {
    return { ok: false, reason: 'lookup-failed', error: String(e?.message ?? e) };
  }
  if (!attachment) return { ok: false, reason: 'attachment-missing' };

  // Add the parent (or the attachment itself if standalone) to the sync-root collection.
  let target = attachment;
  try {
    if (typeof attachment.parentItemID === 'number' && attachment.parentItemID > 0) {
      const parent = Zotero.Items.get(attachment.parentItemID);
      if (parent) target = parent;
    }
  } catch (_e) { /* fall back to attachment */ }

  // Library scope: there is no single sync-root collection to re-add the item
  // to. "Reinstate" simply lifts the suppression — the item resumes syncing as
  // an Unfiled item at the watch-folder root (no Zotero collection mutation).
  if (syncRoot.isLibraryRoot) {
    const snapshot = _snapshotFileRecord(record);
    store.update(record.localPath, {
      state: STATE.CLEAN,
      canonicalCollectionKey: record.canonicalCollectionKey ?? null,
    }, _recordMappingId(record));
    const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
    if (!saveResult.ok) return saveResult;
    return { ok: true };
  }

  try {
    await Zotero.DB.executeTransaction(async () => {
      target.addToCollection(syncRoot.collection.id);
      await target.save();
    });
  } catch (e) {
    return { ok: false, reason: 'save-failed', error: String(e?.message ?? e) };
  }

  const snapshot = _snapshotFileRecord(record);
  const memberships = new Set(record.collectionMembershipKeys || []);
  memberships.add(syncRoot.collection.key);
  store.update(record.localPath, {
    state: STATE.CLEAN,
    canonicalCollectionKey: record.canonicalCollectionKey ?? syncRoot.collection.key,
    collectionMembershipKeys: Array.from(memberships),
  }, _recordMappingId(record));
  const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
  if (!saveResult.ok) return saveResult;
  return { ok: true };
}

async function _keepLocal(record, ctx) {
  const { store } = ctx;
  const snapshot = _snapshotFileRecord(record);
  store.update(record.localPath, { state: STATE.USER_DETACHED }, _recordMappingId(record));
  const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
  if (!saveResult.ok) return saveResult;
  return { ok: true };
}

async function _trash(record, ctx) {
  const { store, watchRoot } = ctx;
  const absPath = _toAbs(watchRoot, record.localPath);
  // FAIL-CLOSED: without an OS-trash API (every supported Zotero) the file is
  // KEPT and the record left untouched — never a TypeError, never a delete.
  if (!isOSTrashAvailable()) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-trash',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'os-trash-unavailable',
      message: `"${record.localPath}" was kept in the watch folder: ${OS_TRASH_UNAVAILABLE_MSG}`,
    });
    return { ok: false, reason: 'os-trash-unavailable', error: OS_TRASH_UNAVAILABLE_MSG };
  }
  try {
    await _moveToOSTrash(absPath);
  } catch (e) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-trash',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'trash-failed',
      message: `Failed to move "${record.localPath}" to OS trash: ${e?.message ?? e}`,
    });
    return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
  }
  // FS mutation already happened; on save() failure we can only roll back
  // the tracking-store changes (the file is already in the OS trash).
  return _applyTombstoneRemove(store, record);
}

async function _moveOutside(record, ctx) {
  const { store, watchRoot, opts } = ctx;
  const targetDir = opts?.targetDir;
  if (!targetDir || typeof targetDir !== 'string') {
    return { ok: false, reason: 'no-target-dir' };
  }
  const srcAbs = _toAbs(watchRoot, record.localPath);
  const filename = _filenameOf(record.localPath);
  if (!filename) return { ok: false, reason: 'invalid-record' };
  const dstAbs = PathUtils.join(targetDir, filename);

  // FAIL-CLOSED: refuse when anything already sits at the destination (or
  // existence can't be determined) — the file stays in the watch folder and
  // the user's existing file is never overwritten. (A same-named DIRECTORY
  // would also make IOUtils.move nest the file inside it, ignoring
  // noOverwrite.)
  if (await IOUtils.exists(dstAbs).catch(() => true)) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-move-outside',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'destination-exists',
      message: `Not moved: "${dstAbs}" already exists (or could not be checked) — "${record.localPath}" kept in the watch folder`,
    });
    return { ok: false, reason: 'destination-exists', error: `"${dstAbs}" already exists (or could not be checked); nothing was moved` };
  }

  // No-clobber single-FILE move. IOUtils.move is fail-closed for ONE file:
  // across volumes Gecko copies then removes, and a failed copy throws and
  // KEEPS the source (at worst a partial copy is left at the destination —
  // never removed here). Never hand IOUtils.move a DIRECTORY: see
  // _renameDirNoCopy (ZW311-DS-02). No copy+remove fallback: the old
  // fallback's overwriting copy + rollback remove(dstAbs) could destroy a file
  // this call never created. On failure the source is kept, nothing removed.
  try {
    await IOUtils.move(srcAbs, dstAbs, { noOverwrite: true });
  } catch (moveErr) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-move-outside',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'move-failed',
      message: `Failed to move "${record.localPath}" outside watch folder: ${moveErr?.message ?? moveErr}`,
    });
    return { ok: false, reason: 'io-error', error: String(moveErr?.message ?? moveErr) };
  }
  // FS mutation already happened; on save() failure we can only roll back
  // the tracking-store changes (the file is at the new location regardless).
  return _applyTombstoneRemove(store, record);
}

// ─── Collection-record resolution handlers ─────────────────────────────────

async function _reinstateCollection(record, ctx) {
  const { store, syncRoot, mapping } = ctx;
  if (!record.zoteroCollectionKey) return { ok: false, reason: 'no-collection-key' };

  // If the old key still resolves to a live collection (e.g. the user
  // re-created it in Zotero by hand), prefer to re-link rather than
  // create a duplicate.
  let live = null;
  try {
    live = await Zotero.Collections.getByLibraryAndKeyAsync(syncRoot.libraryID, record.zoteroCollectionKey);
  } catch (_e) { /* fall through to create */ }

  // Resolve the parent the recreated collection should hang under. Collection
  // scope: always the sync-root collection. Library scope: derived from the
  // folder's path — a top-level folder gets NO parent (top-level collection);
  // a nested folder resolves/creates its parent-folder collection.
  let parentID; // undefined = top-level
  let parentKey = null;
  let parentUnresolved = false;
  if (!syncRoot.isLibraryRoot) {
    parentID = syncRoot.collection.id;
    parentKey = syncRoot.collection.key;
  } else {
    const parentPath = _parentPath(record.localPath);
    if (parentPath) {
      // Under the record's OWN target (ZW311-DS-04), not the legacy scalars.
      const parentColl = await relativePathToCollection(parentPath, { createIfMissing: true }, mapping || undefined).catch(() => null);
      if (parentColl && parentColl.id) { parentID = parentColl.id; parentKey = parentColl.key; }
      else parentUnresolved = true;
    }
  }

  // CP-AMB-01: a nested folder whose parent can't be resolved (e.g. its name
  // matches several collections differing only in letter case) must not be
  // re-created at the TOP level of the library — refuse, nothing created.
  if (!live && parentUnresolved) {
    return { ok: false, reason: 'parent-unresolved' };
  }

  let newKey = record.zoteroCollectionKey;
  if (!live) {
    const name = _lastSegment(record.localPath) || record.localPath || 'Untitled';
    try {
      const created = await Zotero.DB.executeTransaction(async () => {
        const c = new Zotero.Collection();
        c.libraryID = syncRoot.libraryID;
        c.name = name;
        if (typeof parentID === 'number') c.parentID = parentID; // top-level: leave unset
        await c.save();
        return c;
      });
      newKey = created?.key ?? newKey;
    } catch (e) {
      return { ok: false, reason: 'save-failed', error: String(e?.message ?? e) };
    }
  }

  const snapshot = _snapshotCollectionRecord(record);
  const oldKey = record.zoteroCollectionKey;
  // If the collection key changed we need to drop the old record and
  // re-add a fresh one keyed on the new collection key.
  if (newKey !== oldKey) {
    store.removeCollectionRecord(oldKey);
    store.add({
      ...snapshot,
      zoteroCollectionKey: newKey,
      parentCollectionKey: parentKey,
      state: STATE.CLEAN,
    });
  } else {
    // Same key (re-linked). Mutate the existing record in place via a
    // remove+add so the indexes stay coherent and the state flips.
    store.removeCollectionRecord(oldKey);
    store.add({
      ...snapshot,
      parentCollectionKey: parentKey,
      state: STATE.CLEAN,
    });
  }

  try {
    await store.save();
  } catch (saveErr) {
    _rollbackCollectionRecord(store, snapshot, newKey !== oldKey ? newKey : null);
    _reportSaveFailure(saveErr, { localPath: record.localPath, zoteroCollectionKey: oldKey });
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
  return { ok: true };
}

async function _keepLocalCollection(record, ctx) {
  const { store } = ctx;
  const snapshot = _snapshotCollectionRecord(record);
  store.removeCollectionRecord(record.zoteroCollectionKey);
  store.add({ ...snapshot, state: STATE.USER_DETACHED });
  try {
    await store.save();
  } catch (saveErr) {
    _rollbackCollectionRecord(store, snapshot, null);
    _reportSaveFailure(saveErr, { localPath: record.localPath, zoteroCollectionKey: record.zoteroCollectionKey });
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
  return { ok: true };
}

async function _trashCollection(record, ctx) {
  const { store, watchRoot } = ctx;
  const absPath = _toAbs(watchRoot, record.localPath);
  // FAIL-CLOSED: without an OS-trash API (every supported Zotero) the folder
  // is KEPT and the records left untouched — never a TypeError, never a delete.
  if (!isOSTrashAvailable()) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-trash-collection',
      collectionKey: record.zoteroCollectionKey,
      path: record.localPath,
      reason: 'os-trash-unavailable',
      message: `Folder "${record.localPath}" was kept in the watch folder: ${OS_TRASH_UNAVAILABLE_MSG}`,
    });
    return { ok: false, reason: 'os-trash-unavailable', error: OS_TRASH_UNAVAILABLE_MSG };
  }
  try {
    await _moveToOSTrash(absPath);
  } catch (e) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-trash-collection',
      collectionKey: record.zoteroCollectionKey,
      path: record.localPath,
      reason: 'trash-failed',
      message: `Failed to move folder "${record.localPath}" to OS trash: ${e?.message ?? e}`,
    });
    return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
  }
  // FS mutation already happened; on save() failure we can only roll
  // back the tracking-store changes — the folder is already in OS trash.
  return _applyCollectionRemove(store, record);
}

async function _moveOutsideCollection(record, ctx) {
  const { store, watchRoot, opts } = ctx;
  const targetDir = opts?.targetDir;
  if (!targetDir || typeof targetDir !== 'string') {
    return { ok: false, reason: 'no-target-dir' };
  }
  const srcAbs = _toAbs(watchRoot, record.localPath);
  const folderName = _lastSegment(record.localPath);
  if (!folderName) return { ok: false, reason: 'invalid-record' };
  const dstAbs = PathUtils.join(targetDir, folderName);

  // FAIL-CLOSED: refuse when anything already sits at the destination (or
  // existence can't be determined). renameTo does not refuse an existing
  // destination by itself (rename(2) replaces an empty directory; Windows
  // passes MOVEFILE_REPLACE_EXISTING), and the old fallback's rollback
  // recursively removed dstAbs — i.e. the user's pre-existing folder.
  if (await IOUtils.exists(dstAbs).catch(() => true)) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-move-outside-collection',
      collectionKey: record.zoteroCollectionKey,
      path: record.localPath,
      reason: 'destination-exists',
      message: `Not moved: "${dstAbs}" already exists (or could not be checked) — folder "${record.localPath}" kept in the watch folder`,
    });
    return { ok: false, reason: 'destination-exists', error: `"${dstAbs}" already exists (or could not be checked); nothing was moved` };
  }

  // ZW311-DS-02: ONE atomic rename — never IOUtils.move for a folder. Across
  // volumes IOUtils.move copies the tree file by file, SKIPS every file it
  // fails to copy (disk full, >4 GB on FAT32, unreadable…) while still
  // reporting success, then deletes the whole source (Gecko MoveToNative →
  // CopyDirectoryTo + Remove(true)). renameTo either moves the whole folder or
  // throws and leaves it untouched; nothing is ever copied or removed here.
  try {
    _renameDirNoCopy(srcAbs, dstAbs);
  } catch (moveErr) {
    const crossVolume = _isRenameRefusedError(moveErr);
    const message = crossVolume
      ? _crossVolumeMsg(srcAbs, dstAbs, 'in the watch folder')
      : `Failed to move folder "${record.localPath}" outside watch folder: ${moveErr?.message ?? moveErr}`;
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'suppression-move-outside-collection',
      collectionKey: record.zoteroCollectionKey,
      path: record.localPath,
      reason: crossVolume ? 'cross-volume' : 'move-failed',
      message,
    });
    return crossVolume
      ? { ok: false, reason: 'cross-volume', error: message }
      : { ok: false, reason: 'io-error', error: String(moveErr?.message ?? moveErr) };
  }
  // FS mutation already happened; on save() failure we can only roll
  // back the tracking-store changes — the folder is at the new location.
  return _applyCollectionRemove(store, record);
}

// ─── Conflict resolution handlers ──────────────────────────────────────────

async function _restampBaseline(record, ctx) {
  const { store, watchRoot } = ctx;
  const absPath = _toAbs(watchRoot, record.localPath);
  const exists = await IOUtils.exists(absPath).catch(() => false);
  if (!exists) {
    reportWarning({
      category: WARNING_CATEGORY.MISSING_FILE,
      actionType: 'conflict-restamp',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'missing-file',
      message: `Cannot re-stamp baseline: "${record.localPath}" is missing on disk`,
    });
    return { ok: false, reason: 'missing-file' };
  }
  const newHash = await getFileHash(absPath);
  if (!newHash) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'conflict-restamp',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'hash-failed',
      message: `Cannot re-stamp baseline: failed to hash "${record.localPath}"`,
    });
    return { ok: false, reason: 'hash-failed' };
  }
  const snapshot = _snapshotFileRecord(record);
  store.update(record.localPath, { lastSyncedHash: newHash, state: STATE.CLEAN }, _recordMappingId(record));
  const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
  if (!saveResult.ok) return saveResult;
  return { ok: true };
}

async function _discardLocal(record, ctx) {
  const { store, watchRoot, syncRoot } = ctx;
  if (!record.zoteroAttachmentKey) return { ok: false, reason: 'no-attachment-key' };

  let attachment;
  try {
    attachment = await Zotero.Items.getByLibraryAndKeyAsync(syncRoot.libraryID, record.zoteroAttachmentKey);
  } catch (e) {
    return { ok: false, reason: 'lookup-failed', error: String(e?.message ?? e) };
  }
  if (!attachment) return { ok: false, reason: 'attachment-missing' };

  // ZW311-DS-01, before any file IO: a LINKED attachment's file IS the
  // watch-folder file — there is no separate Zotero copy to restore from, and
  // IOUtils.copy(p, p) truncates p to 0 bytes (Gecko opens the destination
  // with O_TRUNC before reading the source; verified on Zotero 10.0.9).
  if (_isLinkedFileAttachment(attachment)) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'conflict-discard-local',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'linked-file',
      message: `"${record.localPath}" was not changed: ${LINKED_FILE_DISCARD_MSG}`,
    });
    return { ok: false, reason: 'linked-file', error: LINKED_FILE_DISCARD_MSG };
  }

  let sourcePath = null;
  try {
    sourcePath = await attachment.getFilePathAsync();
  } catch (_e) { /* falls through */ }
  if (!sourcePath) return { ok: false, reason: 'attachment-missing' };

  const dstAbs = _toAbs(watchRoot, record.localPath);
  // ZW311-DS-01 defence in depth: never copy a file onto (an alias of) itself.
  if (_mayBeSamePath(sourcePath, dstAbs)) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'conflict-discard-local',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'same-file',
      message: `"${record.localPath}" was not changed: ${SAME_FILE_DISCARD_MSG}`,
    });
    return { ok: false, reason: 'same-file', error: SAME_FILE_DISCARD_MSG };
  }
  try {
    await IOUtils.copy(sourcePath, dstAbs);
  } catch (e) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'conflict-discard-local',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'copy-failed',
      message: `Failed to copy attachment file over "${record.localPath}": ${e?.message ?? e}`,
    });
    return { ok: false, reason: 'io-error', error: String(e?.message ?? e) };
  }
  const newHash = await getFileHash(dstAbs);
  if (!newHash) {
    reportWarning({
      category: WARNING_CATEGORY.IO_ERROR,
      actionType: 'conflict-discard-local',
      attachmentKey: record.zoteroAttachmentKey,
      path: record.localPath,
      reason: 'hash-failed',
      message: `Failed to re-hash "${record.localPath}" after discard-local`,
    });
    return { ok: false, reason: 'hash-failed' };
  }
  const snapshot = _snapshotFileRecord(record);
  store.update(record.localPath, { lastSyncedHash: newHash, state: STATE.CLEAN }, _recordMappingId(record));
  const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
  if (!saveResult.ok) return saveResult;
  return { ok: true };
}

async function _pauseSyncFile(record, ctx) {
  const { store } = ctx;
  const snapshot = _snapshotFileRecord(record);
  store.update(record.localPath, { state: STATE.USER_DETACHED }, _recordMappingId(record));
  const saveResult = await _saveWithFileRollback(store, record.localPath, snapshot, record);
  if (!saveResult.ok) return saveResult;
  return { ok: true };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * The tracking-store partition key of a record (`mappingId`, default
 * 'legacy' exactly like trackingStore). Every store call on a record MUST
 * pass it: two watch folders can track the same relative path, and the
 * store's default key would silently hit the 'legacy' record instead.
 */
function _recordMappingId(record) {
  return (record && typeof record.mappingId === 'string' && record.mappingId)
    ? record.mappingId
    : LEGACY_MAPPING_ID;
}

/**
 * Resolve the watch-folder mapping a record belongs to (ZW311-DS-04), or
 * `null` when it cannot be resolved — callers then refuse every disk / Zotero
 * action with `no-watch-root` (fail-closed). Never throws.
 *
 * `getMappingById(id)` returns the ACTIVE mapping with that id. For the
 * 'legacy' id it additionally synthesizes a context from the legacy scalar
 * prefs when no such mapping is active. That synthesis is the runtime root
 * only while the folder-list gate is OFF (single-root install: the
 * synthesized legacy mapping is the one watched folder). With the gate ON it
 * is stale — the `sourcePath` scalar is never written for added folders nor
 * cleared when the folded folder is removed — so a 'legacy' record resolves
 * only if 'legacy' is itself an active mapping (a folded install, or
 * getActiveMappings' malformed-list fallback, which the scanner watches too).
 * A non-legacy id that is not active (removed folder; gate OFF) → null.
 *
 * @param {{mappingId?: string}|string|undefined} recordOrId
 * @returns {import('./mappings.mjs').MappingContext|null}
 */
function _mappingForRecord(recordOrId) {
  const id = (typeof recordOrId === 'string' && recordOrId)
    ? recordOrId
    : _recordMappingId(recordOrId);
  try {
    const mapping = getMappingById(id);
    if (!mapping) return null;
    if (id === LEGACY_MAPPING_ID && isMultiMappingActive()
        && !getActiveMappings().some((m) => m && m.id === LEGACY_MAPPING_ID)) {
      return null;
    }
    return mapping;
  } catch (_e) {
    return null;
  }
}

function _noWatchRoot() {
  return { ok: false, reason: 'no-watch-root', error: NO_WATCH_ROOT_MSG };
}

/**
 * True when a Zotero attachment is (or may be) a LINKED file — Zotero stores
 * only a path to it, so its file is the user's file on disk, not a copy in
 * Zotero storage. Checks `isLinkedFileAttachment()` and `attachmentLinkMode`
 * (`Zotero.Attachments.LINK_MODE_LINKED_FILE`, 2 in every Zotero). Any error
 * → true (cannot rule it out → callers refuse).
 */
function _isLinkedFileAttachment(attachment) {
  try {
    if (typeof attachment.isLinkedFileAttachment === 'function'
        && attachment.isLinkedFileAttachment()) {
      return true;
    }
    const constant = typeof Zotero !== 'undefined' && Zotero.Attachments
      && Zotero.Attachments.LINK_MODE_LINKED_FILE;
    const linked = Number.isInteger(constant) ? constant : 2;
    return Number(attachment.attachmentLinkMode) === linked;
  } catch (_e) {
    return true;
  }
}

/**
 * Refusal heuristic (ZW311-DS-01): true when two absolute paths MAY name the
 * same file. Compares both the raw paths and their `PathUtils.normalize`d
 * forms (Unix: realpath, so symlink aliases are caught; it throws for a
 * missing path — then the raw path stands in), after unifying separators,
 * trimming trailing separators, NFC-folding and case-folding (APFS/HFS+ and
 * NTFS are case-insensitive by default). Only ever used to REFUSE, so a
 * false positive is safe; an unexpected error → true.
 */
function _mayBeSamePath(a, b) {
  const fold = (p) => {
    let s = String(p).replace(/\\/g, '/');
    while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
    return s.normalize('NFC').toLowerCase();
  };
  const norm = (p) => {
    try {
      return (typeof PathUtils !== 'undefined' && typeof PathUtils.normalize === 'function')
        ? PathUtils.normalize(p)
        : p;
    } catch (_e) {
      return p;
    }
  };
  try {
    return fold(a) === fold(b) || fold(norm(a)) === fold(norm(b));
  } catch (_e) {
    return true;
  }
}

/**
 * Move a FOLDER with ONE atomic rename — never a copy (ZW311-DS-02).
 *
 * IOUtils.move must not be used for a directory: across volumes Gecko falls
 * back to CopyDirectoryTo, which skips every entry it fails to copy and still
 * returns success, and then Remove(true)s the source (nsLocalFileUnix
 * MoveToNative) — silent, permanent data loss. `nsIFile.renameTo` is rename(2)
 * / MoveFileExW without MOVEFILE_COPY_ALLOWED: it moves the whole tree in one
 * step or throws — cross-volume as NS_ERROR_FILE_ACCESS_DENIED — leaving the
 * source untouched. It does NOT refuse an existing destination by itself
 * (rename(2) replaces an empty directory; Windows passes
 * MOVEFILE_REPLACE_EXISTING), so callers MUST run the read-only existence
 * pre-check first. Throws on any failure (including no XPCOM / no renameTo);
 * never deletes, never copies.
 *
 * @param {string} srcAbs
 * @param {string} dstAbs
 */
function _renameDirNoCopy(srcAbs, dstAbs) {
  const parentAbs = PathUtils.parent(dstAbs);
  const leafName = PathUtils.filename(dstAbs);
  if (!parentAbs || !leafName || leafName === '.' || leafName === '..') {
    throw new Error(`invalid destination "${dstAbs}"`);
  }
  const src = _localFile(srcAbs);
  if (typeof src.renameTo !== 'function') throw new Error('nsIFile.renameTo is unavailable');
  src.renameTo(_localFile(parentAbs), leafName);
}

function _localFile(absPath) {
  const file = Components.classes['@mozilla.org/file/local;1']
    .createInstance(Components.interfaces.nsIFile);
  file.initWithPath(absPath);
  return file;
}

/**
 * Whether a renameTo failure is Gecko's refusal to rename across volumes
 * (EXDEV / ERROR_NOT_SAME_DEVICE → NS_ERROR_FILE_ACCESS_DENIED; a permission
 * refusal maps to the same code, so the message names both causes).
 */
function _isRenameRefusedError(e) {
  if (!e) return false;
  if (e.result === NS_ERROR_FILE_ACCESS_DENIED || e.name === 'NS_ERROR_FILE_ACCESS_DENIED') return true;
  return /NS_ERROR_FILE_ACCESS_DENIED|2152857621|0x80520015|EXDEV|cross-device|NOT_SAME_DEVICE/i
    .test(String(e.message ?? e));
}

function _crossVolumeMsg(srcAbs, dstAbs, keptWhere) {
  return `Folder "${srcAbs}" was not moved: it is on a different drive than "${dstAbs}" `
    + '(or the move was not permitted). Folders are only ever moved in one step within '
    + `a drive, so nothing was copied or deleted — the folder was left where it is (${keptWhere}). `
    + 'Move it by hand in Finder / File Explorer if you still want it there.';
}

function _toAbs(root, rel) {
  if (!rel) return root;
  if (rel.startsWith('/')) return rel;
  if (/^[A-Za-z]:[\\/]/.test(rel)) return rel;
  const segs = rel.split('/').filter((s) => s.trim() !== '');
  if (segs.length === 0) return root;
  return PathUtils.join(root, ...segs);
}

function _filenameOf(p) {
  if (typeof p !== 'string') return '';
  const parts = p.split('/');
  return parts[parts.length - 1] || '';
}

function _lastSegment(p) {
  if (typeof p !== 'string') return '';
  const parts = p.split('/').filter((s) => s.trim() !== '');
  return parts[parts.length - 1] || '';
}

/**
 * The parent relative path of a sync-root-relative folder path, or '' if the
 * folder is top-level. e.g. 'Projects/Alpha/Beta' → 'Projects/Alpha';
 * 'Projects' → ''. Used in library scope to resolve a recreated collection's
 * parent.
 */
function _parentPath(p) {
  if (typeof p !== 'string') return '';
  const parts = p.split('/').filter((s) => s.trim() !== '');
  parts.pop();
  return parts.join('/');
}

/**
 * Shallow snapshot of a FileRecord deep enough to restore it: scalar
 * fields are copied by value and the membership array is cloned.
 */
function _snapshotFileRecord(record) {
  return {
    ...record,
    collectionMembershipKeys: Array.isArray(record.collectionMembershipKeys)
      ? [...record.collectionMembershipKeys]
      : [],
  };
}

/**
 * Shallow snapshot of a CollectionRecord.
 */
function _snapshotCollectionRecord(record) {
  return { ...record };
}

/**
 * Restore a FileRecord to a previously-captured snapshot. Used by
 * rollback paths when `store.save()` fails after an in-memory mutation
 * has already been applied.
 */
function _rollbackFileRecord(store, localPath, snapshot) {
  const mappingId = _recordMappingId(snapshot);
  const current = store.getByLocalPath(localPath, mappingId);
  if (!current) return;
  // Reset every field that was on the snapshot, including the membership array.
  Object.assign(current, snapshot, {
    collectionMembershipKeys: Array.isArray(snapshot.collectionMembershipKeys)
      ? [...snapshot.collectionMembershipKeys]
      : [],
  });
  // Re-run the store's internal index rebuild without forcing a save —
  // calling update() does the rebuild for us.
  store.update(localPath, {}, mappingId);
}

/**
 * Restore a CollectionRecord to a previously-captured snapshot. If the
 * resolution created a NEW collection record under a different key,
 * pass `newKey` so the freshly-added record is removed too.
 */
function _rollbackCollectionRecord(store, snapshot, newKey) {
  if (newKey) {
    store.removeCollectionRecord(newKey);
  } else {
    store.removeCollectionRecord(snapshot.zoteroCollectionKey);
  }
  store.add({ ...snapshot });
}

/**
 * Common path for TRASH / MOVE_OUTSIDE on a FileRecord: tombstone +
 * remove + save with rollback. The FS mutation has already happened by
 * the time this runs, so on save() failure we can only roll back the
 * tracking-store changes — the file is already gone from disk.
 */
async function _applyTombstoneRemove(store, record) {
  const mappingId = _recordMappingId(record);
  const tombstone = createTombstoneRecord({
    mappingId,
    objectType: 'file',
    localPath: record.localPath,
    canonicalLocalPath: record.canonicalLocalPath,
    zoteroAttachmentKey: record.zoteroAttachmentKey,
    zoteroItemKey: record.zoteroItemKey,
    deletedFrom: 'local',
    originalHash: record.lastSyncedHash,
  });
  const snapshot = _snapshotFileRecord(record);
  store.add(tombstone);
  // Only THIS record's mapping (ZW311-DS-04): the default key is 'legacy'.
  store.remove(record.localPath, mappingId);
  try {
    await store.save();
  } catch (saveErr) {
    _rollbackTombstoneRemove(store, snapshot, tombstone);
    _reportSaveFailure(saveErr, record);
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
  return { ok: true };
}

/**
 * Common path for TRASH / MOVE_OUTSIDE on a CollectionRecord: remove
 * the collection record, drop any FileRecords that lived under it, and
 * save. Same rollback semantics as `_applyTombstoneRemove` — the FS
 * mutation isn't reversible from here.
 *
 * Only FileRecords of the SAME watch folder (mappingId) are dropped
 * (ZW311-DS-04): another watch folder can hold a same-named folder whose
 * records share the relative-path prefix.
 */
async function _applyCollectionRemove(store, record) {
  const collectionSnapshot = _snapshotCollectionRecord(record);
  const mappingId = _recordMappingId(record);
  const childPrefix = record.localPath ? record.localPath + '/' : '';
  const removedChildren = [];
  const allFiles = store.getAllOfType('file');
  for (const f of allFiles) {
    if (_recordMappingId(f) !== mappingId) continue;
    if (f.localPath === record.localPath
      || (childPrefix && f.localPath.startsWith(childPrefix))) {
      removedChildren.push(_snapshotFileRecord(f));
    }
  }
  store.removeCollectionRecord(record.zoteroCollectionKey);
  for (const child of removedChildren) {
    store.remove(child.localPath, _recordMappingId(child));
  }
  try {
    await store.save();
  } catch (saveErr) {
    // Restore: re-add the collection and every child file we removed.
    store.add({ ...collectionSnapshot });
    for (const child of removedChildren) {
      store.add({ ...child });
    }
    _reportSaveFailure(saveErr, { localPath: record.localPath, zoteroAttachmentKey: null });
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
  return { ok: true };
}

/**
 * Restore a FileRecord that was tombstoned + removed (used when save()
 * fails after the in-memory mutation). The fresh tombstone is dropped
 * from the tombstone array and the original record is re-added.
 */
function _rollbackTombstoneRemove(store, recordSnapshot, tombstone) {
  // Drop the freshly-added tombstone. _tombstones is an internal
  // array; we touch it by identity to avoid removing pre-existing
  // tombstones for the same path.
  const arr = store._tombstones;
  if (Array.isArray(arr)) {
    const idx = arr.lastIndexOf(tombstone);
    if (idx >= 0) arr.splice(idx, 1);
  }
  // Re-insert the original file record.
  store.add({ ...recordSnapshot });
}

/**
 * Mutate a FileRecord via store.update + store.save with rollback on
 * save failure. Returns `{ok:true}` on success or `{ok:false, reason:
 * 'save-failed', error}` if the save throws. Also surfaces the failure
 * via warningSink.
 */
async function _saveWithFileRollback(store, localPath, snapshot, record) {
  try {
    await store.save();
    return { ok: true };
  } catch (saveErr) {
    _rollbackFileRecord(store, localPath, snapshot);
    _reportSaveFailure(saveErr, record);
    return { ok: false, reason: 'save-failed', error: String(saveErr?.message ?? saveErr) };
  }
}

/**
 * Surface a tracking-store save() failure through the warning sink so
 * the user knows their resolution didn't persist. Called AFTER the
 * in-memory state has been rolled back, so the message accurately
 * reflects that the resolution was rolled back rather than left in a
 * silent-half-applied state.
 */
function _reportSaveFailure(err, record) {
  reportWarning({
    category: WARNING_CATEGORY.IO_ERROR,
    actionType: 'suppression-save',
    attachmentKey: record?.zoteroAttachmentKey ?? null,
    path: record?.localPath ?? null,
    reason: 'tracking-save-failed',
    message: `Suppression resolution rolled back: tracking-v2.json write failed (${err?.message ?? err}).`,
  });
}

/**
 * Whether this platform exposes an OS-trash API (XPCOM `nsIFile.moveToTrash`).
 * No supported Zotero does — the method is absent from Gecko 115 and 140
 * (Zotero 7–10) — so the TRASH resolutions fail closed (file/folder KEPT)
 * and the prefs pane does not offer them. Any error → false.
 *
 * @returns {boolean}
 */
export function isOSTrashAvailable() {
  try {
    if (typeof Components === 'undefined' || !Components.classes || !Components.interfaces) return false;
    const file = Components.classes['@mozilla.org/file/local;1']
      .createInstance(Components.interfaces.nsIFile);
    return typeof file.moveToTrash === 'function';
  } catch (_e) {
    return false;
  }
}

/**
 * Move `absPath` to the OS trash via XPCOM nsIFile, where the platform has
 * it (callers gate on `isOSTrashAvailable()`). Works for both files and
 * directories. Throws — never deletes — when the API is missing or the
 * trash call fails, so the caller keeps the file. Synchronous on the XPCOM
 * side but wrapped in async to keep the resolver's API uniform.
 */
async function _moveToOSTrash(absPath) {
  const file = Components.classes['@mozilla.org/file/local;1']
    .createInstance(Components.interfaces.nsIFile);
  file.initWithPath(absPath);
  if (typeof file.moveToTrash !== 'function') throw new Error(OS_TRASH_UNAVAILABLE_MSG);
  file.moveToTrash();
}
