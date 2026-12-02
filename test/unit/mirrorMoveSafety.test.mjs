/**
 * Fail-closed disk moves in content/mirrorExecutor.mjs (ZW10-MIR-01 / -02,
 * ZW311-DS-02 / -05 / -07, ZW311-F2 / -F4 / -F5).
 *
 * Runs the real executor + real TrackingStore against an in-memory disk that
 * follows Gecko ESR 140 semantics, so "nothing was deleted, nested or
 * overwritten" is checked on the disk itself, not only on mock call counts:
 *   - IOUtils move/copy reject when the source is missing;
 *   - move/copy INTO an existing directory put the source inside it, whatever
 *     `noOverwrite` says (IOUtils CopyOrMoveSync, case 1);
 *   - `noOverwrite` rejects only for an existing non-directory destination;
 *   - copy without `noOverwrite` overwrites; remove({recursive}) unlinks;
 *   - IOUtils.move across `volumes` (nsLocalFileUnix MoveToNative on EXDEV):
 *     a file is copied then removed (a failed copy throws, source kept); a
 *     DIRECTORY is copied entry by entry SKIPPING every entry that fails
 *     (CopyDirectoryTo), then the source is removed recursively — the data
 *     loss of ZW311-DS-02;
 *   - nsIFile.renameTo (RenameToNative): one rename(2) — never copies; across
 *     volumes it throws NS_ERROR_FILE_ACCESS_DENIED; an existing empty
 *     directory (or file onto file) is REPLACED, a non-empty one refuses;
 *   - IOUtils.getChildren returns each child under its on-disk name;
 *   - `caseInsensitive` folds lookups like default APFS / NTFS.
 *
 * Covers:
 *   MS-1 moveFolder refusals (already moved / missing / existing destination /
 *        unverifiable case-only alias / destination inside source / tracked
 *        destination / exists() error) and the happy path
 *   MS-2 moveItem refusals (existing tracked + untracked file, tracked-but-
 *        absent destination, already moved, case-only alias), mapping scoping
 *        of the tracked-destination check, and the happy path
 *   MS-3 a failed move is never followed by copy/remove (disk unchanged)
 *   MS-4 Mode 3 plugin-trash move refusals keep tracking (legacy single-root)
 *   MS-5 scenario: Finder rename Methods → Procedures while Mode 2 runs — the
 *        plugin's own collection-modify echo (delivered INSIDE the Zotero save
 *        by an awaiting notifier stub) must leave the renamed folder intact,
 *        for legacy single-root and folder-list (minted mapping id) installs
 *   MS-6 scenario: stale descendant record + later modify (MIR-03 shape) must
 *        not delete the moved subfolder
 *   MS-7 folders move with one atomic nsIFile.renameTo, never IOUtils.move:
 *        a cross-volume folder move is refused and keeps every file (DS-02)
 *   MS-8 moveItem: a record of the SAME attachment never blocks its own move;
 *        another attachment's record or a file on disk still does (F2 / DS-07)
 *   MS-9 moveFolder: an ORPHANED destination claimant is re-pointed / dropped
 *        (tracking only) so the move proceeds; every other claimant refuses (F4)
 *   MS-10 letter-case-only renames: the Finder echo is a silent already-moved;
 *        a Zotero-side folder rename goes through a temporary name, with
 *        rollback; everything uncertain refuses (DS-05 / F5)
 *   MS-11 scenario: case-only collection renames through the real
 *        collectionWatcher (Finder echo + Zotero-side rename)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../content/utils.mjs', async () => {
  const actual = await vi.importActual('../../content/utils.mjs');
  return { ...actual, getPref: vi.fn(), getFileHash: vi.fn() };
});
// Collaborators of collectionWatcher that the collection-modify path never
// reaches (adoption only runs for UNtracked collections).
vi.mock('../../content/baseline.mjs', () => ({
  adoptCollectionSubtree: vi.fn(async () => ({ ok: true, copies: 0, mkdirs: 0, errors: 0 })),
  isBaselineNeeded: vi.fn(async () => false),
  copyAttachmentToCanonical: vi.fn(async () => 'skipped'),
}));
vi.mock('../../content/itemMembershipHandler.mjs', () => ({
  handleCollectionItemEvent: vi.fn(async () => {}),
}));

import { execute, init, reset } from '../../content/mirrorExecutor.mjs';
import * as collectionWatcher from '../../content/collectionWatcher.mjs';
import { adoptCollectionSubtree } from '../../content/baseline.mjs';
import { TrackingStore, createFileRecord, createCollectionRecord, STATE } from '../../content/trackingStore.mjs';
import { getRecent, _resetForTesting as resetWarnings } from '../../content/warningSink.mjs';
import { getPref, getFileHash } from '../../content/utils.mjs';

// ─── In-memory disk (Gecko IOUtils + nsIFile semantics) ───────────────────

/** An XPCOM failure as JS sees it (nsIFile.renameTo throws these). */
const NS = {
  NOT_FOUND: ['NS_ERROR_FILE_NOT_FOUND', 0x80520012],
  ACCESS_DENIED: ['NS_ERROR_FILE_ACCESS_DENIED', 0x80520015],
  NOT_DIR: ['NS_ERROR_FILE_DESTINATION_NOT_DIR', 0x8052000e],
  NOT_EMPTY: ['NS_ERROR_FILE_DIR_NOT_EMPTY', 0x80520014],
  FAILURE: ['NS_ERROR_FAILURE', 0x80004005],
};
function xpcomError([name, result]) {
  return Object.assign(
    new Error(`Component returned failure code: 0x${result.toString(16)} (${name}) [nsIFile.renameTo]`),
    { name, result },
  );
}

function makeDisk({ caseInsensitive = false, volumes = [] } = {}) {
  const nodes = new Map(); // folded path → { path, type: 'dir'|'file', data, uncopyable? }
  const norm = (p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);
  const key = (p) => (caseInsensitive ? norm(p).toLowerCase() : norm(p));
  const parentOf = (p) => { p = norm(p); const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
  const leafOf = (p) => { p = norm(p); return p.slice(p.lastIndexOf('/') + 1); };
  const get = (p) => nodes.get(key(p)) || null;
  const subtree = (p) => { const k = key(p); return [...nodes.keys()].filter((n) => n === k || n.startsWith(k + '/')); };
  const err = (name, msg) => Object.assign(new Error(msg), { name });
  // A path's volume: the longest mount prefix it sits under ('/' = the boot volume).
  const volumeOf = (p) => {
    const k = key(p);
    let best = '/';
    for (const v of volumes) {
      const vk = key(v);
      if ((k === vk || k.startsWith(vk + '/')) && vk.length > best.length) best = vk;
    }
    return best;
  };
  const mkdirp = (p) => {
    p = norm(p);
    if (get(p)) return;
    if (p !== '/') mkdirp(parentOf(p));
    nodes.set(key(p), { path: p, type: 'dir' });
  };
  const relocate = (src, dst, keepSrc) => {
    const srcPath = get(src).path;
    const keys = subtree(src).sort();
    const moved = keys.map((k) => nodes.get(k));
    if (!keepSrc) for (const k of keys) nodes.delete(k);
    mkdirp(parentOf(dst));
    for (const n of moved) {
      const np = norm(dst) + n.path.slice(srcPath.length);
      nodes.set(key(np), { ...n, path: np });
    }
  };
  // nsLocalFileUnix::MoveToNative after rename(2) failed with EXDEV.
  const crossVolumeMove = (src, target) => {
    const srcNode = get(src);
    if (srcNode.type === 'file') {
      if (srcNode.uncopyable) throw err('NotWritableError', `Could not move ${src}: no space left on device`); // source kept
      mkdirp(parentOf(target));
      nodes.set(key(target), { ...srcNode, path: norm(target) });
      nodes.delete(key(src));
      return;
    }
    // CopyDirectoryTo: entry by entry, every failed entry SKIPPED, still NS_OK;
    // then Remove(true) of the whole source.
    const srcPath = srcNode.path;
    const keys = subtree(src).sort();
    const entries = keys.map((k) => nodes.get(k));
    mkdirp(parentOf(target));
    for (const n of entries) {
      if (n.uncopyable) continue;
      const np = norm(target) + n.path.slice(srcPath.length);
      if (n.type === 'dir') mkdirp(np);
      else { mkdirp(parentOf(np)); nodes.set(key(np), { ...n, path: np }); }
    }
    for (const k of keys) nodes.delete(k);
  };
  const copyOrMove = (src, dst, { noOverwrite = false } = {}, keepSrc) => {
    if (!get(src)) throw err('NotFoundError', `Could not ${keepSrc ? 'copy' : 'move'} source file(${src}) because it does not exist`);
    let target = dst;
    const d = get(dst);
    if (d && d.type === 'dir') {
      target = norm(dst) + '/' + leafOf(src);
      if (key(target) === key(src) || key(target).startsWith(key(src) + '/')) {
        throw err('OperationError', `Could not move ${src} into itself`);
      }
      // → into the existing directory
    } else {
      if (d && noOverwrite) throw err('NoModificationAllowedError', `Destination ${dst} exists`);
      if (d) for (const k of subtree(dst)) nodes.delete(k); // overwrite
    }
    if (!keepSrc && volumeOf(src) !== volumeOf(target)) { crossVolumeMove(src, target); return; }
    relocate(src, target, keepSrc);
  };
  // nsIFile.renameTo — RenameToNative: one rename(2), EXDEV → ACCESS_DENIED.
  const renames = [];
  let failRename = null;
  const renameTo = (srcPath, parentPath, newName) => {
    const target = norm(parentPath) + '/' + newName;
    if (failRename) { const e = failRename(norm(srcPath), target); if (e) throw e; }
    const src = get(srcPath);
    if (!src) throw xpcomError(NS.NOT_FOUND);
    const parent = get(parentPath);
    if (parent && parent.type !== 'dir') throw xpcomError(NS.NOT_DIR);
    if (!parent) mkdirp(parentPath); // GetNativeTargetPathName creates a missing parent
    if (volumeOf(srcPath) !== volumeOf(target)) throw xpcomError(NS.ACCESS_DENIED); // never copies
    if (key(target).startsWith(key(srcPath) + '/')) throw xpcomError(NS.FAILURE); // EINVAL
    const t = get(target);
    if (t && key(target) !== key(srcPath)) {
      // rename(2) REPLACES an empty directory (or a file with a file); else it fails.
      if (t.type === 'dir' && src.type === 'dir' && subtree(target).length === 1) nodes.delete(key(target));
      else if (t.type === 'file' && src.type === 'file') nodes.delete(key(target));
      else throw xpcomError(t.type === 'dir' ? NS.NOT_EMPTY : NS.NOT_DIR);
    }
    renames.push([norm(srcPath), target]);
    relocate(srcPath, target, false); // same entry on a case-insensitive disk: just re-spelled
  };
  const components = {
    classes: {
      '@mozilla.org/file/local;1': {
        createInstance: vi.fn(() => {
          const f = {
            path: null,
            initWithPath: vi.fn((p) => { f.path = p; }),
            exists: vi.fn(() => !!get(f.path)),
            renameTo: vi.fn((newParent, newName) => renameTo(f.path, newParent.path, newName)),
          };
          return f;
        }),
      },
    },
    interfaces: { nsIFile: {} },
  };
  const api = {
    exists: vi.fn(async (p) => !!get(p)),
    makeDirectory: vi.fn(async (p, { createAncestors = true, ignoreExisting = true } = {}) => {
      if (get(p)) { if (!ignoreExisting) throw err('NoModificationAllowedError', `${p} exists`); return; }
      if (!createAncestors && !get(parentOf(p))) throw err('NotFoundError', `no parent for ${p}`);
      mkdirp(p);
    }),
    move: vi.fn(async (src, dst, opts) => copyOrMove(src, dst, opts, false)),
    copy: vi.fn(async (src, dst, opts = {}) => {
      if (get(src)?.type === 'dir' && !opts.recursive) throw err('InvalidAccessError', 'directory copy needs recursive');
      copyOrMove(src, dst, opts, true);
    }),
    remove: vi.fn(async (p, { recursive = false, ignoreAbsent = true } = {}) => {
      if (!get(p)) { if (!ignoreAbsent) throw err('NotFoundError', `${p} absent`); return; }
      const keys = subtree(p);
      if (keys.length > 1 && !recursive) throw err('OperationError', `${p} not empty`);
      for (const k of keys) nodes.delete(k);
    }),
    // Each child under the caller's parent path + its ON-DISK leaf name.
    getChildren: vi.fn(async (dir) => {
      const n = get(dir);
      if (!n) throw err('NotFoundError', `Could not get children of \`${dir}': directory does not exist`);
      if (n.type !== 'dir') throw err('NotFoundError', `Could not get children of \`${dir}': file is not a directory`);
      const k = key(dir);
      return [...nodes.values()]
        .filter((c) => key(c.path) !== k && key(parentOf(c.path)) === k)
        .map((c) => norm(dir) + '/' + leafOf(c.path));
    }),
    writeJSON: vi.fn(async () => {}),
  };
  return {
    api,
    components,
    renames,
    /** Make renameTo throw: `fn(src, target)` returns an Error to throw, or null. */
    failRenameWhen(fn) { failRename = fn; },
    writeFile(p, text, extra = {}) { mkdirp(parentOf(p)); nodes.set(key(p), { path: norm(p), type: 'file', data: text, ...extra }); },
    mkdir: mkdirp,
    read(p) { const n = get(p); return n && n.type === 'file' ? n.data : null; },
    list(prefix = '/watch') {
      return [...nodes.values()].map((n) => n.path)
        .filter((p) => p === prefix || p.startsWith(prefix + '/')).sort();
    },
  };
}

// ─── Fixtures ──────────────────────────────────────────────────────────────

let disk;
let prefs;

function useDisk(opts) {
  disk = makeDisk(opts);
  Object.assign(IOUtils, disk.api);
  // Local XPCOM stub (test/setup/geckoMocks.js's nsIFile has no renameTo).
  globalThis.Components = disk.components;
  return disk;
}

const hashOf = (text) => `sha:${text}`;

function makeStore() {
  const store = new TrackingStore();
  store.dataFile = null; // save() resolves immediately; nothing is written
  store._initialized = true;
  return store;
}

function file(localPath, key, text, extra = {}) {
  return createFileRecord({
    localPath, canonicalLocalPath: localPath, zoteroAttachmentKey: key,
    lastSyncedHash: hashOf(text), state: STATE.CLEAN, ...extra,
  });
}

/** IO that could destroy, overwrite or relocate bytes. */
function expectNoMutatingIO() {
  expect(IOUtils.move).not.toHaveBeenCalled();
  expect(IOUtils.copy).not.toHaveBeenCalled();
  expect(IOUtils.remove).not.toHaveBeenCalled();
  expect(IOUtils.makeDirectory).not.toHaveBeenCalled();
  expect(disk.renames).toEqual([]);
}

/** A folder move/rename made only with nsIFile.renameTo — no IOUtils move/copy/remove. */
function expectOnlyRenames(expected) {
  expect(IOUtils.move).not.toHaveBeenCalled();
  expect(IOUtils.copy).not.toHaveBeenCalled();
  expect(IOUtils.remove).not.toHaveBeenCalled();
  expect(disk.renames).toEqual(expected);
}

const debugLines = () => Zotero.debug.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  Zotero.debug = vi.fn();
  Zotero.logError = vi.fn();
  reset();
  resetWarnings();
  prefs = { sourcePath: '/watch', mode: 'mode2' };
  getPref.mockImplementation((k) => prefs[k]);
  getFileHash.mockImplementation(async (p) => {
    const data = disk ? disk.read(p) : null;
    return data == null ? null : hashOf(data);
  });
  useDisk();
});

// ─── MS-1: moveFolder ──────────────────────────────────────────────────────

describe('MS-1: moveFolder is fail-closed', () => {
  it('missing source + existing destination (already moved): no IO, destination intact, tracking unchanged, no warning', async () => {
    disk.writeFile('/watch/Procedures/a.pdf', 'A');
    disk.writeFile('/watch/Procedures/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('Methods/a.pdf', 'K1', 'A'));
    init({ trackingStore: store });
    const before = disk.list();

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'METH', oldRelativePath: 'Methods', newRelativePath: 'Procedures' },
    });

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(before);
    expect(disk.read('/watch/Procedures/notes.docx')).toBe('untracked');
    expect(store.getCollectionRecord('METH').localPath).toBe('Methods');
    expect(store.getByLocalPath('Methods/a.pdf')).toBeTruthy();
    expect(getRecent(10)).toEqual([]);
  });

  it('neither folder on disk: MISSING_FILE warning, no IO, tracking unchanged', async () => {
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'METH', oldRelativePath: 'Methods', newRelativePath: 'Procedures' },
    });

    expect(result).toEqual({ ok: false, reason: 'source-missing' });
    expectNoMutatingIO();
    expect(getRecent(1)[0]).toMatchObject({ category: 'missing-file', reason: 'source-missing', collectionKey: 'METH' });
    expect(store.getCollectionRecord('METH').localPath).toBe('Methods');
  });

  it('onto an existing directory: refused, nothing nested, both folders + both records intact', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    disk.writeFile('/watch/B/y.pdf', 'Y');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    store.add(createCollectionRecord({ localPath: 'B', zoteroCollectionKey: 'CB', state: STATE.CLEAN }));
    store.add(file('A/x.pdf', 'KX', 'X'));
    store.add(file('B/y.pdf', 'KY', 'Y'));
    init({ trackingStore: store });
    const before = disk.list();

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: false });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(before); // no /watch/B/A nesting
    expect(store.getCollectionRecord('CA').localPath).toBe('A');
    expect(store.getCollectionRecord('CB').localPath).toBe('B');
    expect(store.getByLocalPath('A/x.pdf').zoteroAttachmentKey).toBe('KX');
    expect(store.getByLocalPath('B/y.pdf').zoteroAttachmentKey).toBe('KY');
    expect(getRecent(1)[0]).toMatchObject({ category: 'conflict-blocked', reason: 'destination-exists' });
  });

  it('case-only rename on a case-insensitive disk whose on-disk spelling cannot be read: refused (the destination IS the source), nothing changes', async () => {
    useDisk({ caseInsensitive: true });
    disk.writeFile('/watch/methods/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('methods/x.pdf', 'KX', 'X'));
    init({ trackingStore: store });
    IOUtils.getChildren.mockRejectedValue(new Error('NotReadableError: permission denied'));

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'METH', oldRelativePath: 'methods', newRelativePath: 'Methods' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(['/watch', '/watch/methods', '/watch/methods/x.pdf']);
    expect(store.getCollectionRecord('METH').localPath).toBe('methods');
    expect(getRecent(1)[0]).toMatchObject({ category: 'conflict-blocked', reason: 'destination-exists' });
    expect(getRecent(1)[0].message).toMatch(/letter case/);
  });

  it('case-only rename on a case-SENSITIVE disk still moves (destination genuinely free)', async () => {
    disk.writeFile('/watch/methods/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'METH', oldRelativePath: 'methods', newRelativePath: 'Methods' },
    });

    expect(result.ok).toBe(true);
    expect(disk.read('/watch/Methods/x.pdf')).toBe('X');
    expectOnlyRenames([['/watch/methods', '/watch/Methods']]); // one plain rename, no temp name
  });

  it('destination inside the source: refused before any IO', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'A/Sub/A' },
    });

    expect(result).toEqual({ ok: false, reason: 'destination-inside-source' });
    expectNoMutatingIO();
    expect(IOUtils.exists).not.toHaveBeenCalled();
    expect(disk.list()).toEqual(['/watch', '/watch/A', '/watch/A/x.pdf']);
  });

  it('destination still claimed by another collection record (its folder gone from disk): refused, both records intact', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    store.add(createCollectionRecord({ localPath: 'B', zoteroCollectionKey: 'CB', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(result).toEqual({ ok: false, reason: 'destination-tracked', claimedBy: 'CB' });
    expectNoMutatingIO();
    expect(store.getCollectionRecord('CA').localPath).toBe('A');
    expect(store.getCollectionRecord('CB')).toMatchObject({ localPath: 'B', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
  });

  it('an existence check that errors refuses (io-error) instead of guessing', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    init({ trackingStore: store });
    IOUtils.exists.mockImplementation(async (p) => {
      if (p === '/watch/B') throw new Error('NotAllowedError: permission denied');
      return p === '/watch/A';
    });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'io-error' });
    expectNoMutatingIO();
    expect(getRecent(1)[0]).toMatchObject({ category: 'io-error', reason: 'io-error' });
  });

  it('happy path: moves the folder (with its untracked files) and rewrites tracking', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    disk.writeFile('/watch/A/sub/y.pdf', 'Y');
    disk.writeFile('/watch/A/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    store.add(file('A/x.pdf', 'KX', 'X'));
    store.add(file('A/sub/y.pdf', 'KY', 'Y'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'P/C' },
    });

    expect(result).toEqual({ ok: true });
    // ONE atomic folder rename (ZW311-DS-02) — never IOUtils.move/copy/remove.
    expectOnlyRenames([['/watch/A', '/watch/P/C']]);
    expect(disk.list()).toEqual([
      '/watch', '/watch/P', '/watch/P/C', '/watch/P/C/notes.docx',
      '/watch/P/C/sub', '/watch/P/C/sub/y.pdf', '/watch/P/C/x.pdf',
    ]);
    expect(store.getCollectionRecord('CA').localPath).toBe('P/C');
    expect(store.getByLocalPath('A/x.pdf')).toBe(null);
    expect(store.getByLocalPath('P/C/x.pdf').canonicalLocalPath).toBe('P/C/x.pdf');
    expect(store.getByLocalPath('P/C/sub/y.pdf').canonicalLocalPath).toBe('P/C/sub/y.pdf');
  });
});

// ─── MS-2: moveItem ────────────────────────────────────────────────────────

describe('MS-2: moveItem is fail-closed', () => {
  function seedXY(store, { yTracked = true, yOnDisk = true } = {}) {
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    if (yOnDisk) disk.writeFile('/watch/B/paper.pdf', 'Y-bytes');
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    if (yTracked) store.add(file('B/paper.pdf', 'ATTY', 'Y-bytes'));
  }
  const moveXtoB = () => execute({
    type: 'moveItem',
    payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'B/paper.pdf', newCanonicalCollectionKey: 'CB' },
  });

  it('onto another item\'s same-named file: refused; both files and both records intact', async () => {
    const store = makeStore();
    seedXY(store);
    init({ trackingStore: store });

    const result = await moveXtoB();

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists' });
    expectNoMutatingIO();
    expect(disk.read('/watch/A/paper.pdf')).toBe('X-bytes');
    expect(disk.read('/watch/B/paper.pdf')).toBe('Y-bytes');
    expect(store.getByLocalPath('A/paper.pdf')).toMatchObject({ zoteroAttachmentKey: 'ATTX', state: STATE.CLEAN });
    expect(store.getByLocalPath('B/paper.pdf')).toMatchObject({ zoteroAttachmentKey: 'ATTY', state: STATE.CLEAN });
    expect(getRecent(1)[0]).toMatchObject({ category: 'conflict-blocked', reason: 'destination-exists', attachmentKey: 'ATTX' });
  });

  it('onto an existing UNtracked file: refused, the file is not overwritten', async () => {
    const store = makeStore();
    seedXY(store, { yTracked: false });
    init({ trackingStore: store });

    const result = await moveXtoB();

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists' });
    expectNoMutatingIO();
    expect(disk.read('/watch/B/paper.pdf')).toBe('Y-bytes');
    expect(store.getByLocalPath('A/paper.pdf').zoteroAttachmentKey).toBe('ATTX');
  });

  it('onto a path another record claims while its file is absent: refused, that record is not replaced', async () => {
    const store = makeStore();
    seedXY(store, { yOnDisk: false });
    init({ trackingStore: store });

    const result = await moveXtoB();

    expect(result).toEqual({ ok: false, reason: 'destination-tracked', claimedBy: 'ATTY' });
    expectNoMutatingIO();
    expect(disk.read('/watch/A/paper.pdf')).toBe('X-bytes');
    expect(store.getByLocalPath('B/paper.pdf').zoteroAttachmentKey).toBe('ATTY');
    expect(store.getByLocalPath('A/paper.pdf').zoteroAttachmentKey).toBe('ATTX');
  });

  it('source gone and the file already at its destination (Finder-move echo): already-moved, no IO, no warning', async () => {
    disk.writeFile('/watch/B/paper.pdf', 'X-bytes'); // user already moved it
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await moveXtoB();

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expectNoMutatingIO();
    expect(getRecent(10)).toEqual([]);
    expect(store.getByLocalPath('A/paper.pdf')).toBeTruthy(); // re-keyed by the scan, not here
  });

  it('case-only rename on a case-insensitive disk: refused, nothing changes', async () => {
    useDisk({ caseInsensitive: true });
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'a/paper.pdf' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(['/watch', '/watch/A', '/watch/A/paper.pdf']);
  });

  it('a record at the same relative path in ANOTHER watch folder does not block the move', async () => {
    prefs = {
      ...prefs,
      watchMappingsMulti: true,
      watchMappings: JSON.stringify([
        { id: 'm1', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 },
        { id: 'm2', sourcePath: '/other', scopeMode: 'collection', syncRootCollectionKey: 'ROOT2', syncRootLibraryID: 1 },
      ]),
    };
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    disk.writeFile('/other/B/paper.pdf', 'Y-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' }));
    store.add(file('B/paper.pdf', 'ATTY', 'Y-bytes', { mappingId: 'm2' }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'B/paper.pdf', mappingId: 'm1' },
    });

    expect(result).toEqual({ ok: true });
    expect(disk.read('/watch/B/paper.pdf')).toBe('X-bytes');
    expect(disk.read('/other/B/paper.pdf')).toBe('Y-bytes');
    expect(store.getByLocalPath('B/paper.pdf', 'm2').zoteroAttachmentKey).toBe('ATTY');
  });

  it('happy path: moves the file and re-keys its record', async () => {
    const store = makeStore();
    seedXY(store);
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'C/paper.pdf', newCanonicalCollectionKey: 'CC' },
    });

    expect(result).toEqual({ ok: true });
    expect(IOUtils.move).toHaveBeenCalledWith('/watch/A/paper.pdf', '/watch/C/paper.pdf', { noOverwrite: true });
    expect(disk.read('/watch/C/paper.pdf')).toBe('X-bytes');
    expect(disk.read('/watch/A/paper.pdf')).toBe(null);
    expect(store.getByLocalPath('A/paper.pdf')).toBe(null);
    expect(store.getByLocalPath('C/paper.pdf')).toMatchObject({ zoteroAttachmentKey: 'ATTX', canonicalCollectionKey: 'CC' });
    expect(store.getByLocalPath('B/paper.pdf').zoteroAttachmentKey).toBe('ATTY');
  });
});

// ─── MS-3: a failed move does nothing further ──────────────────────────────

describe('MS-3: a failed move is never followed by copy or remove', () => {
  it('moveFolder: the rename throws → disk unchanged, no move/copy/remove, tracking unchanged', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    store.add(file('A/x.pdf', 'KX', 'X'));
    init({ trackingStore: store });
    disk.failRenameWhen(() => xpcomError(NS.FAILURE)); // EINVAL et al.

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'move-failed' });
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(disk.read('/watch/A/x.pdf')).toBe('X');
    expect(store.getCollectionRecord('CA').localPath).toBe('A');
    expect(store.getByLocalPath('A/x.pdf')).toBeTruthy();
  });

  it('moveItem: move rejects → both files untouched, no copy/remove', async () => {
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });
    IOUtils.move.mockRejectedValueOnce(new Error('NoModificationAllowedError'));

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'B/paper.pdf' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'move-failed' });
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(disk.read('/watch/A/paper.pdf')).toBe('X-bytes');
    expect(store.getByLocalPath('A/paper.pdf')).toBeTruthy();
  });
});

// ─── MS-4: Mode 3 plugin-trash move (legacy single-root) ───────────────────

describe('MS-4: zoteroCollectionDeleted (legacy Mode 3) refusals keep the folder and tracking', () => {
  beforeEach(() => {
    prefs = { sourcePath: '/watch', mode: 'mode3' }; // single-root: no clamp
  });

  it('a trash slot inside the folder being trashed is refused (collection named ".zotero-watch-trash")', async () => {
    disk.writeFile('/watch/.zotero-watch-trash/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: '.zotero-watch-trash', zoteroCollectionKey: 'ODD', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'zoteroCollectionDeleted',
      payload: { collectionKey: 'ODD', oldRelativePath: '.zotero-watch-trash' },
    });

    expect(result).toEqual({ ok: false, reason: 'destination-inside-source' });
    expectNoMutatingIO();
    expect(store.getCollectionRecord('ODD')).toBeTruthy();
    expect(disk.read('/watch/.zotero-watch-trash/x.pdf')).toBe('X');
  });

  it('an unverifiable trash slot (exists() errors) is refused; nothing moved, tracking kept', async () => {
    disk.writeFile('/watch/Methods/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });
    const realExists = IOUtils.exists.getMockImplementation();
    IOUtils.exists.mockImplementation(async (p) => {
      if (p.startsWith('/watch/.zotero-watch-trash')) throw new Error('NotReadableError');
      return realExists(p);
    });

    const result = await execute({
      type: 'zoteroCollectionDeleted',
      payload: { collectionKey: 'METH', oldRelativePath: 'Methods' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'io-error' });
    expectNoMutatingIO();
    expect(store.getCollectionRecord('METH')).toBeTruthy();
    expect(disk.read('/watch/Methods/x.pdf')).toBe('X');
  });

  it('an unverifiable SOURCE (exists() errors) is not taken as "already missing": tracking is kept', async () => {
    disk.writeFile('/watch/Methods/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('Methods/x.pdf', 'KX', 'X'));
    init({ trackingStore: store });
    IOUtils.exists.mockRejectedValue(new Error('NotReadableError: volume unavailable'));

    const result = await execute({
      type: 'zoteroCollectionDeleted',
      payload: { collectionKey: 'METH', oldRelativePath: 'Methods' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'io-error' });
    expectNoMutatingIO();
    expect(store.getCollectionRecord('METH')).toBeTruthy();
    expect(store.getByLocalPath('Methods/x.pdf')).toBeTruthy();
    expect(getRecent(1)[0]).toMatchObject({ category: 'io-error', actionType: 'deleteFolder' });
  });
});

// ─── MS-5 / MS-6: rename-echo scenarios through the real collectionWatcher ─

/**
 * Zotero 10 runs observers INSIDE the save: saveTx → DB commit callbacks →
 * Notifier.commit → `await Promise.resolve(observer.notify(...))`
 * (xpcom/notifier.js:167, db.js:532-536). This stub reproduces exactly that
 * for 'collection' observers; it is local to this file on purpose.
 */
let observers;
const collections = new Map();

class FakeCollection {
  constructor({ id, key, name, parentID = false, libraryID = 1 }) {
    Object.assign(this, { id, key, name, parentID, libraryID, deleted: false });
    collections.set(id, this);
  }
  get treeViewID() { return `C${this.id}`; }
  getChildItems() { return []; }
  async saveTx() {
    for (const { obs, types } of observers) {
      if (!types.includes('collection')) continue;
      await Promise.resolve(obs.notify('modify', 'collection', [this.id], { [this.id]: {} }));
    }
    return true;
  }
}

/**
 * The post-save half of watchFolder._renameTrackedCollection, re-stated here
 * so this file exercises the executor's echo handling without importing
 * watchFolder.mjs: re-key the collection record and every descendant
 * file/collection record of the same mapping from `oldRel` to `newRel`.
 */
function applyRenameSweep(store, mappingId, oldRel, newRel) {
  const under = (p) => p === oldRel || p.startsWith(oldRel + '/');
  const inMapping = (r) => (r.mappingId || 'legacy') === mappingId;
  for (const c of store.getAllOfType('collection').filter(inMapping)) {
    if (!under(c.localPath)) continue;
    store.add(createCollectionRecord({ ...c, localPath: newRel + c.localPath.slice(oldRel.length) }));
  }
  for (const f of store.getAllOfType('file').filter(inMapping)) {
    if (!under(f.localPath)) continue;
    const np = newRel + f.localPath.slice(oldRel.length);
    store.remove(f.localPath, f.mappingId);
    store.add(createFileRecord({ ...f, localPath: np, canonicalLocalPath: np }));
  }
}

/** Zotero.Collections data-layer stubs over the FakeCollection registry. */
function useCollectionRegistry() {
  observers = [];
  collections.clear();
  Zotero.Collections.get = vi.fn((id) => collections.get(id) || false);
  Zotero.Collections.getByLibraryAndKey = vi.fn((lib, key) =>
    [...collections.values()].find((c) => c.libraryID === lib && c.key === key) || false);
  Zotero.Collections.getByLibraryAndKeyAsync = vi.fn(async (lib, key) =>
    Zotero.Collections.getByLibraryAndKey(lib, key));
  Zotero.Collections.getByParent = vi.fn((pid) => [...collections.values()].filter((c) => c.parentID === pid));
}

/** Route Zotero.Notifier observers into `observers` (FakeCollection.saveTx awaits them). */
function useAwaitingNotifier() {
  Zotero.Notifier.registerObserver = vi.fn((obs, types) => {
    observers.push({ obs, types });
    return `obs-${observers.length}`;
  });
  Zotero.Notifier.unregisterObserver = vi.fn();
  collectionWatcher.__test_setDebounceMs(0);
}

describe('MS-5/MS-6: rename-echo scenarios (real collectionWatcher + awaiting notifier)', () => {
  beforeEach(() => {
    useCollectionRegistry();
    useAwaitingNotifier();
  });

  afterEach(() => {
    collectionWatcher.stop();
  });

  const installs = [
    {
      label: 'legacy single-root install',
      mappingId: 'legacy',
      prefs: { sourcePath: '/watch', scopeMode: 'library', mode: 'mode2' },
    },
    {
      label: 'folder-list install (minted mapping id)',
      mappingId: 'cc661a73',
      prefs: {
        sourcePath: '/elsewhere', // the stale scalar must not be used
        mode: 'mode2',
        watchMappingsMulti: true,
        watchMappings: JSON.stringify([{ id: 'cc661a73', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 }]),
      },
    },
  ];

  for (const install of installs) {
    it(`MS-5 (${install.label}): Finder rename Methods → Procedures — the plugin's own modify echo leaves the renamed folder intact`, async () => {
      prefs = install.prefs;
      const m = install.mappingId;
      // Disk AFTER the user's Finder rename (incl. a file the plugin never tracked).
      disk.writeFile('/watch/Procedures/paper-a.pdf', 'A');
      disk.writeFile('/watch/Procedures/Sub/paper-b.pdf', 'B');
      disk.writeFile('/watch/Procedures/notes.docx', 'untracked');
      // Tracking BEFORE the plugin noticed (old name everywhere).
      const store = makeStore();
      store.add(createCollectionRecord({ mappingId: m, localPath: 'Methods', zoteroCollectionKey: 'METHKEY1', state: STATE.CLEAN }));
      store.add(createCollectionRecord({ mappingId: m, localPath: 'Methods/Sub', zoteroCollectionKey: 'SUBKEY01', parentCollectionKey: 'METHKEY1', state: STATE.CLEAN }));
      store.add(file('Methods/paper-a.pdf', 'ATTA0001', 'A', { mappingId: m }));
      store.add(file('Methods/Sub/paper-b.pdf', 'ATTB0001', 'B', { mappingId: m }));
      const coll = new FakeCollection({ id: 11, key: 'METHKEY1', name: 'Methods' });
      new FakeCollection({ id: 12, key: 'SUBKEY01', name: 'Sub', parentID: 11 });
      init({ trackingStore: store });
      collectionWatcher.start({ _trackingStore: store });
      const diskAfterRename = disk.list();

      // watchFolder._renameTrackedCollection, step 1: rename + saveTx. Zotero
      // awaits the plugin's own observer inside this save, while tracking still
      // says "Methods" → collectionWatcher emits moveFolder Methods → Procedures.
      coll.name = 'Procedures';
      await coll.saveTx();

      expect(debugLines().some((l) => l.includes('collectionWatcher emit moveFolder') && l.includes('"newRelativePath":"Procedures"'))).toBe(true);
      expect(debugLines().some((l) => l.includes('already moved on disk'))).toBe(true);
      expectNoMutatingIO();
      expect(disk.list()).toEqual(diskAfterRename);
      expect(disk.read('/watch/Procedures/notes.docx')).toBe('untracked');
      expect(getRecent(10)).toEqual([]);
      // The echo did not rewrite tracking (and did not re-stamp the mapping).
      expect(store.getCollectionRecord('METHKEY1')).toMatchObject({ localPath: 'Methods', mappingId: m });

      // Step 2: _renameTrackedCollection's own post-save sweep re-keys tracking.
      applyRenameSweep(store, m, 'Methods', 'Procedures');
      // A later modify of the same collection is now a no-op for the mirror.
      await coll.saveTx();

      expectNoMutatingIO();
      expect(disk.list()).toEqual(diskAfterRename);
      expect(store.getCollectionRecord('METHKEY1')).toMatchObject({ localPath: 'Procedures', mappingId: m });
      expect(store.getCollectionRecord('SUBKEY01').localPath).toBe('Procedures/Sub');
      expect(store.getByLocalPath('Procedures/paper-a.pdf', m).zoteroAttachmentKey).toBe('ATTA0001');
      expect(store.getByLocalPath('Procedures/Sub/paper-b.pdf', m).zoteroAttachmentKey).toBe('ATTB0001');
      expect(adoptCollectionSubtree).not.toHaveBeenCalled();
    });
  }

  it('MS-6: a stale descendant record (parent already moved) + a later modify never deletes the moved subfolder', async () => {
    prefs = { sourcePath: '/watch', scopeMode: 'library', mode: 'mode2' };
    // Parent A was renamed A → A2 in Zotero and mirrored; the child's
    // CollectionRecord was left at the old path 'A/B' (ZW10-MIR-03).
    disk.writeFile('/watch/A2/a.pdf', 'a');
    disk.writeFile('/watch/A2/B/b.pdf', 'b');
    disk.writeFile('/watch/A2/B/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A2', zoteroCollectionKey: 'AKEY0001', state: STATE.CLEAN }));
    store.add(createCollectionRecord({ localPath: 'A/B', zoteroCollectionKey: 'BKEY0001', parentCollectionKey: 'AKEY0001', state: STATE.CLEAN }));
    store.add(file('A2/a.pdf', 'ATTA', 'a'));
    store.add(file('A2/B/b.pdf', 'ATTB', 'b'));
    new FakeCollection({ id: 21, key: 'AKEY0001', name: 'A2' });
    const b = new FakeCollection({ id: 22, key: 'BKEY0001', name: 'B', parentID: 21 });
    init({ trackingStore: store });
    collectionWatcher.start({ _trackingStore: store });
    const before = disk.list();

    // Any later save of B (e.g. a relation added by copying it to a group)
    // emits moveFolder A/B → A2/B from the stale record.
    await b.saveTx();

    expect(debugLines().some((l) => l.includes('already moved on disk'))).toBe(true);
    expectNoMutatingIO();
    expect(disk.list()).toEqual(before);
    expect(disk.read('/watch/A2/B/notes.docx')).toBe('untracked');
  });
});

// ─── MS-7: folders move with ONE atomic nsIFile.renameTo (ZW311-DS-02) ─────

describe('MS-7: folder moves use nsIFile.renameTo — never IOUtils.move/copy/remove', () => {
  it('moveFolder renames through renameTo(<parent nsIFile>, <new leaf>) exactly once', async () => {
    disk.writeFile('/watch/A/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'CA', state: STATE.CLEAN }));
    init({ trackingStore: store });
    const created = [];
    const createInstance = disk.components.classes['@mozilla.org/file/local;1'].createInstance;
    createInstance.mockImplementation(((orig) => () => { const f = orig(); created.push(f); return f; })(createInstance.getMockImplementation()));

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CA', oldRelativePath: 'A', newRelativePath: 'P/Q' },
    });

    expect(result).toEqual({ ok: true });
    const renamers = created.filter((f) => f.renameTo.mock.calls.length > 0);
    expect(renamers).toHaveLength(1);
    expect(renamers[0].path).toBe('/watch/A');
    const [newParent, newName] = renamers[0].renameTo.mock.calls[0];
    expect(newParent.path).toBe('/watch/P');
    expect(newName).toBe('Q');
    expectOnlyRenames([['/watch/A', '/watch/P/Q']]);
    expect(disk.read('/watch/P/Q/x.pdf')).toBe('X');
  });

  it('a folder move that would cross volumes is refused (cross-volume): EVERY file stays, tracking unchanged, IO_ERROR warning', async () => {
    // /watch/Ext is a mount point inside the watch tree (e.g. a symlinked USB
    // stick). big.pdf cannot be copied to the boot volume (too big / no space):
    // Gecko's IOUtils.move would skip it, report success and delete the source.
    useDisk({ volumes: ['/watch/Ext'] });
    disk.writeFile('/watch/Ext/Fieldwork/a.pdf', 'A');
    disk.writeFile('/watch/Ext/Fieldwork/big.pdf', 'BIG', { uncopyable: true });
    disk.writeFile('/watch/Ext/Fieldwork/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Ext/Fieldwork', zoteroCollectionKey: 'CF', state: STATE.CLEAN }));
    store.add(file('Ext/Fieldwork/a.pdf', 'KA', 'A'));
    store.add(file('Ext/Fieldwork/big.pdf', 'KB', 'BIG'));
    init({ trackingStore: store });
    const before = disk.list();

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'CF', oldRelativePath: 'Ext/Fieldwork', newRelativePath: 'Fieldwork' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'cross-volume' });
    expectOnlyRenames([]); // the single rename attempt threw; nothing was copied
    expect(disk.list()).toEqual(before);
    expect(disk.read('/watch/Ext/Fieldwork/big.pdf')).toBe('BIG');
    expect(disk.read('/watch/Ext/Fieldwork/notes.docx')).toBe('untracked');
    expect(store.getCollectionRecord('CF').localPath).toBe('Ext/Fieldwork');
    expect(store.getByLocalPath('Ext/Fieldwork/big.pdf').zoteroAttachmentKey).toBe('KB');
    const w = getRecent(1)[0];
    expect(w).toMatchObject({ category: 'io-error', reason: 'cross-volume', actionType: 'moveFolder', collectionKey: 'CF' });
    expect(w.message).toMatch(/left in place/);
    expect(w.message).toMatch(/cross drives/);
  });

  it('Mode 3 plugin-trash move across volumes: folder, files and tracking all kept (cross-volume)', async () => {
    prefs = { sourcePath: '/watch', mode: 'mode3' }; // legacy single-root: no clamp
    useDisk({ volumes: ['/watch/Ext'] });
    disk.writeFile('/watch/Ext/Methods/a.pdf', 'A');
    disk.writeFile('/watch/Ext/Methods/big.pdf', 'BIG', { uncopyable: true });
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Ext/Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('Ext/Methods/a.pdf', 'KA', 'A'));
    store.add(file('Ext/Methods/big.pdf', 'KB', 'BIG'));
    init({ trackingStore: store });
    const before = disk.list();

    const result = await execute({
      type: 'zoteroCollectionDeleted',
      payload: { collectionKey: 'METH', oldRelativePath: 'Ext/Methods' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'cross-volume' });
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    // Everything is where it was; the only addition is the (empty) trash parent.
    expect(disk.list().filter((p) => !p.startsWith('/watch/.zotero-watch-trash'))).toEqual(before);
    expect(disk.list('/watch/.zotero-watch-trash')).toEqual(['/watch/.zotero-watch-trash', '/watch/.zotero-watch-trash/Ext']);
    expect(disk.read('/watch/Ext/Methods/big.pdf')).toBe('BIG');
    expect(store.getCollectionRecord('METH')).toBeTruthy();
    expect(store.getByLocalPath('Ext/Methods/a.pdf')).toBeTruthy();
    expect(getRecent(1)[0]).toMatchObject({ category: 'io-error', reason: 'cross-volume', actionType: 'deleteFolder' });
    expect(getRecent(1)[0].message).toMatch(/left in place/);
  });

  it('Mode 3 plugin-trash move on one volume: a single renameTo into .zotero-watch-trash', async () => {
    prefs = { sourcePath: '/watch', mode: 'mode3' };
    disk.writeFile('/watch/Methods/a.pdf', 'A');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('Methods/a.pdf', 'KA', 'A'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'zoteroCollectionDeleted',
      payload: { collectionKey: 'METH', oldRelativePath: 'Methods' },
    });

    expect(result).toMatchObject({ ok: true, reason: 'moved-to-plugin-trash' });
    expectOnlyRenames([['/watch/Methods', '/watch/.zotero-watch-trash/Methods']]);
    expect(disk.read('/watch/.zotero-watch-trash/Methods/a.pdf')).toBe('A');
  });

  it('a single FILE still moves with IOUtils.move + noOverwrite (never renameTo), across volumes too', async () => {
    useDisk({ volumes: ['/watch/Ext'] });
    disk.writeFile('/watch/Ext/A/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('Ext/A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'Ext/A/paper.pdf', newCanonicalPath: 'B/paper.pdf' },
    });

    expect(result).toEqual({ ok: true });
    expect(IOUtils.move).toHaveBeenCalledWith('/watch/Ext/A/paper.pdf', '/watch/B/paper.pdf', { noOverwrite: true });
    expect(disk.renames).toEqual([]);
    expect(disk.read('/watch/B/paper.pdf')).toBe('X-bytes');
  });

  it('a FILE whose cross-volume copy fails keeps its source (IOUtils.move throws → move-failed, no copy/remove)', async () => {
    useDisk({ volumes: ['/watch/Ext'] });
    disk.writeFile('/watch/Ext/A/paper.pdf', 'X-bytes', { uncopyable: true });
    const store = makeStore();
    store.add(file('Ext/A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'Ext/A/paper.pdf', newCanonicalPath: 'B/paper.pdf' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'move-failed' });
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(disk.read('/watch/Ext/A/paper.pdf')).toBe('X-bytes');
    expect(store.getByLocalPath('Ext/A/paper.pdf')).toBeTruthy();
  });
});

// ─── MS-8: moveItem never treats its own attachment as "another" claimant ──

describe('MS-8: moveItem — a record of the SAME attachment does not block its own move (ZW311-F2 / DS-07)', () => {
  const useMintedMapping = () => {
    prefs = {
      ...prefs,
      watchMappingsMulti: true,
      watchMappings: JSON.stringify([{ id: 'm1', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 }]),
    };
  };
  const moveItem = (from, to, extra = {}) => execute({
    type: 'moveItem',
    payload: { attachmentKey: 'ATTX', oldCanonicalPath: from, newCanonicalPath: to, mappingId: 'm1', ...extra },
  });

  it('a stale record of this attachment at the destination no longer blocks: file moved, record re-keyed, no warning', async () => {
    useMintedMapping();
    disk.writeFile('/watch/C/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' })); // stale: file already gone
    store.add(file('C/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' })); // live record
    init({ trackingStore: store });

    const result = await moveItem('C/paper.pdf', 'A/paper.pdf', { newCanonicalCollectionKey: 'CA' });

    expect(result).toEqual({ ok: true });
    expect(disk.read('/watch/A/paper.pdf')).toBe('X-bytes');
    expect(disk.read('/watch/C/paper.pdf')).toBe(null);
    expect(store.getByLocalPath('A/paper.pdf', 'm1')).toMatchObject({ zoteroAttachmentKey: 'ATTX', canonicalCollectionKey: 'CA' });
    expect(getRecent(10)).toEqual([]);
  });

  it('end to end on a minted mapping: move A → C, then straight back C → A (undo of a mis-drag): both move the file', async () => {
    useMintedMapping();
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' }));
    init({ trackingStore: store });

    expect(await moveItem('A/paper.pdf', 'C/paper.pdf')).toEqual({ ok: true });
    expect(await moveItem('C/paper.pdf', 'A/paper.pdf')).toEqual({ ok: true });

    expect(disk.read('/watch/A/paper.pdf')).toBe('X-bytes');
    expect(disk.read('/watch/C/paper.pdf')).toBe(null);
    expect(store.getByLocalPath('A/paper.pdf', 'm1').zoteroAttachmentKey).toBe('ATTX');
    expect(getRecent(10)).toEqual([]);
  });

  it('ANOTHER attachment\'s record at the destination still blocks (destination-tracked), nothing moved', async () => {
    useMintedMapping();
    disk.writeFile('/watch/C/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTY', 'Y-bytes', { mappingId: 'm1' })); // other item, file absent
    store.add(file('C/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' }));
    init({ trackingStore: store });

    const result = await moveItem('C/paper.pdf', 'A/paper.pdf');

    expect(result).toEqual({ ok: false, reason: 'destination-tracked', claimedBy: 'ATTY' });
    expectNoMutatingIO();
    expect(disk.read('/watch/C/paper.pdf')).toBe('X-bytes');
    expect(store.getByLocalPath('A/paper.pdf', 'm1').zoteroAttachmentKey).toBe('ATTY');
  });

  it('a FILE physically at the destination is still refused by the pre-flight, even under this attachment\'s own stale record', async () => {
    useMintedMapping();
    disk.writeFile('/watch/A/paper.pdf', 'someone else\'s bytes');
    disk.writeFile('/watch/C/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' })); // stale record, but a file IS there
    store.add(file('C/paper.pdf', 'ATTX', 'X-bytes', { mappingId: 'm1' }));
    init({ trackingStore: store });

    const result = await moveItem('C/paper.pdf', 'A/paper.pdf');

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: false });
    expectNoMutatingIO();
    expect(disk.read('/watch/A/paper.pdf')).toBe('someone else\'s bytes');
    expect(disk.read('/watch/C/paper.pdf')).toBe('X-bytes');
  });
});

// ─── MS-9: orphaned destination claimants of moveFolder (ZW311-F4) ─────────

describe('MS-9: moveFolder cleans up an ORPHANED destination claimant (tracking only); every other claimant refuses', () => {
  beforeEach(() => {
    prefs = { sourcePath: '/watch', scopeMode: 'library', mode: 'mode2' };
    useCollectionRegistry();
  });

  /**
   * Folder "B" was deleted in Finder earlier (Mode 2 suppressed collection B's
   * record, and its file record went MISSING); since then collection B was
   * renamed / trashed in Zotero, and collection X was renamed to "B".
   */
  function seed({ cbName = 'B2', cbDeleted = false, cbState = STATE.OUT_OF_SCOPE_SUPPRESSED, withSub = true, subDeleted, mappingId, withOldFile = true } = {}) {
    const m = mappingId ? { mappingId } : {};
    disk.writeFile('/watch/X/x.pdf', 'X');
    disk.writeFile('/watch/X/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ ...m, localPath: 'X', zoteroCollectionKey: 'CX', state: STATE.CLEAN }));
    store.add(file('X/x.pdf', 'KX', 'X', m));
    store.add(createCollectionRecord({ ...m, localPath: 'B', zoteroCollectionKey: 'CB', state: cbState }));
    if (withSub) {
      store.add(createCollectionRecord({ ...m, localPath: 'B/sub', zoteroCollectionKey: 'CBSUB', parentCollectionKey: 'CB', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    }
    if (withOldFile) store.add(file('B/old.pdf', 'KOLD', 'old', { ...m, state: STATE.MISSING }));
    // A file elsewhere whose canonical copy lived in B (multi-collection item).
    store.add(file('Other/multi.pdf', 'KMULTI', 'multi', { ...m, canonicalLocalPath: 'B/multi.pdf' }));
    new FakeCollection({ id: 1, key: 'CX', name: 'B' });
    const cb = new FakeCollection({ id: 2, key: 'CB', name: cbName });
    if (cbDeleted) cb.deleted = true;
    if (withSub) {
      const sub = new FakeCollection({ id: 3, key: 'CBSUB', name: 'sub', parentID: 2 });
      if (subDeleted ?? cbDeleted) sub.deleted = true;
    }
    init({ trackingStore: store });
    return store;
  }
  const moveXtoB = (extra = {}) => execute({
    type: 'moveFolder',
    payload: { collectionKey: 'CX', oldRelativePath: 'X', newRelativePath: 'B', ...extra },
  });
  const expectRefusedUntouched = (store, result, claimedBy = 'CB') => {
    expect(result).toEqual({ ok: false, reason: 'destination-tracked', claimedBy });
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(disk.renames).toEqual([]);
    expect(disk.read('/watch/X/x.pdf')).toBe('X');
    expect(store.getCollectionRecord('CX').localPath).toBe('X');
    expect(store.getCollectionRecord('CB').localPath).toBe('B');
    expect(getRecent(1)[0]).toMatchObject({ category: 'conflict-blocked', reason: 'destination-tracked' });
  };

  it('collection now elsewhere ("B2"): the orphan and everything under it are re-pointed to B2 (states kept, no IO there), then X → B proceeds', async () => {
    const store = seed();

    const result = await moveXtoB();

    expect(result).toEqual({ ok: true });
    expectOnlyRenames([['/watch/X', '/watch/B']]);
    expect(disk.list()).toEqual(['/watch', '/watch/B', '/watch/B/notes.docx', '/watch/B/x.pdf']); // B2 not created
    expect(store.getCollectionRecord('CX').localPath).toBe('B');
    expect(store.getByLocalPath('B/x.pdf').zoteroAttachmentKey).toBe('KX');
    expect(store.getCollectionRecord('CB')).toMatchObject({ localPath: 'B2', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    expect(store.getCollectionRecord('CBSUB')).toMatchObject({ localPath: 'B2/sub', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    expect(store.getByLocalPath('B/old.pdf')).toBe(null);
    expect(store.getByLocalPath('B2/old.pdf')).toMatchObject({ zoteroAttachmentKey: 'KOLD', state: STATE.MISSING, canonicalLocalPath: 'B2/old.pdf' });
    expect(store.getByLocalPath('Other/multi.pdf').canonicalLocalPath).toBe('B2/multi.pdf');
    expect(getRecent(10)).toEqual([]);
  });

  it('re-pointing keeps the records\' mapping ids (folder-list install, minted mapping id)', async () => {
    prefs = {
      sourcePath: '/elsewhere', mode: 'mode2', watchMappingsMulti: true,
      watchMappings: JSON.stringify([{ id: 'm1', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 }]),
    };
    const store = seed({ mappingId: 'm1' });

    const result = await moveXtoB({ mappingId: 'm1' });

    expect(result).toEqual({ ok: true });
    expect(disk.read('/watch/B/x.pdf')).toBe('X');
    expect(store.getCollectionRecord('CB')).toMatchObject({ localPath: 'B2', mappingId: 'm1', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    expect(store.getCollectionRecord('CBSUB')).toMatchObject({ localPath: 'B2/sub', mappingId: 'm1' });
    expect(store.getByLocalPath('B2/old.pdf', 'm1')).toMatchObject({ zoteroAttachmentKey: 'KOLD', mappingId: 'm1', state: STATE.MISSING });
    expect(store.getByLocalPath('B/old.pdf', 'm1')).toBe(null);
  });

  it('collection in the Zotero trash: the orphan (and its trashed subcollection\'s record) is dropped, then X → B proceeds', async () => {
    const store = seed({ cbDeleted: true, withOldFile: false });

    const result = await moveXtoB();

    expect(result).toEqual({ ok: true });
    expectOnlyRenames([['/watch/X', '/watch/B']]);
    expect(store.getCollectionRecord('CB')).toBe(null);
    expect(store.getCollectionRecord('CBSUB')).toBe(null);
    expect(store.getCollectionRecord('CX').localPath).toBe('B');
    expect(getRecent(10)).toEqual([]);
  });

  it('F4: a "gone" orphan that still has file records inside the destination is NOT dropped — refused, nothing changes', async () => {
    const store = seed({ cbDeleted: true }); // B/old.pdf (MISSING) still tracked under B
    expectRefusedUntouched(store, await moveXtoB());
    expect(store.getByLocalPath('B/old.pdf')).toMatchObject({ zoteroAttachmentKey: 'KOLD', state: STATE.MISSING });
  });

  it('F2: a dead claimant from ANOTHER watch folder is never cleaned up by this move — refused', async () => {
    prefs = {
      sourcePath: '/elsewhere', mode: 'mode2', watchMappingsMulti: true,
      watchMappings: JSON.stringify([
        { id: 'm1', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 },
        { id: 'legacy', sourcePath: '/watchA', scopeMode: 'library', syncRootLibraryID: 1 },
      ]),
    };
    const store = seed({ mappingId: 'legacy', cbDeleted: true, withOldFile: false });
    // the mover's record is mis-stamped 'legacy' (MIR-07) so 'legacy' records are in scope as claimants
    const result = await moveXtoB({ mappingId: 'm1' });
    expect(result).toMatchObject({ ok: false, reason: 'destination-tracked', claimedBy: 'CB' });
    expect(store.getCollectionRecord('CB')).toMatchObject({ localPath: 'B' });
    expect(disk.renames).toEqual([]);
  });

  it('collection erased from Zotero entirely: the orphan is dropped, then X → B proceeds', async () => {
    const store = seed({ withSub: false, withOldFile: false });
    collections.delete(2); // CB no longer exists at all

    const result = await moveXtoB();

    expect(result).toEqual({ ok: true });
    expect(store.getCollectionRecord('CB')).toBe(null);
    expect(disk.read('/watch/B/x.pdf')).toBe('X');
  });

  it('a LIVE claimant (CLEAN record) still refuses, nothing changes', async () => {
    const store = seed({ cbState: STATE.CLEAN });
    expectRefusedUntouched(store, await moveXtoB());
    expect(store.getCollectionRecord('CBSUB').localPath).toBe('B/sub');
  });

  it('a dead claimant whose folder EXISTS still refuses (the pre-flight stops it: destination-exists)', async () => {
    const store = seed();
    disk.writeFile('/watch/B/kept.pdf', 'kept');

    const result = await moveXtoB();

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists' });
    expectNoMutatingIO();
    expect(disk.read('/watch/B/kept.pdf')).toBe('kept');
    expect(store.getCollectionRecord('CB')).toMatchObject({ localPath: 'B', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
  });

  it('a dead claimant whose folder reappears after the pre-flight (or cannot be checked) still refuses', async () => {
    for (const late of [async () => true, async () => { throw new Error('NotReadableError'); }]) {
      vi.clearAllMocks();
      resetWarnings();
      reset();
      useDisk();
      useCollectionRegistry();
      const store = seed();
      let probes = 0;
      const realExists = IOUtils.exists.getMockImplementation();
      IOUtils.exists.mockImplementation(async (p) => (p === '/watch/B' && probes++ > 0 ? late() : realExists(p)));

      expectRefusedUntouched(store, await moveXtoB());
      expect(store.getCollectionRecord('CBSUB').localPath).toBe('B/sub');
    }
  });

  it('a dead claimant whose collection STILL resolves to the destination (another collection named "B") still refuses', async () => {
    const store = seed({ cbName: 'B' });
    expectRefusedUntouched(store, await moveXtoB());
  });

  it('re-point target already on disk: refused, and that folder is untouched', async () => {
    const store = seed();
    disk.writeFile('/watch/B2/foreign.pdf', 'foreign');

    expectRefusedUntouched(store, await moveXtoB());
    expect(disk.read('/watch/B2/foreign.pdf')).toBe('foreign');
  });

  it('re-point target claimed by another record: refused', async () => {
    const store = seed();
    store.add(createCollectionRecord({ localPath: 'B2', zoteroCollectionKey: 'COTHER', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    new FakeCollection({ id: 9, key: 'COTHER', name: 'B2' });

    expectRefusedUntouched(store, await moveXtoB());
    expect(store.getCollectionRecord('COTHER').localPath).toBe('B2');
  });

  it('collection gone but a descendant\'s collection still exists: refused (nothing dropped)', async () => {
    const store = seed({ cbDeleted: true, subDeleted: false });
    expectRefusedUntouched(store, await moveXtoB());
    expect(store.getCollectionRecord('CBSUB').localPath).toBe('B/sub');
  });

  it('collection that no longer maps to any folder of this watch folder (unsafe name): refused', async () => {
    const store = seed({ cbName: 'a/b' });
    expectRefusedUntouched(store, await moveXtoB());
  });
});

// ─── MS-10: letter-case-only renames (ZW311-DS-05 / F5) ────────────────────

describe('MS-10: letter-case-only renames on a case-insensitive disk', () => {
  beforeEach(() => {
    useDisk({ caseInsensitive: true });
  });

  function seedMethods() {
    disk.writeFile('/watch/methods/x.pdf', 'X');
    disk.writeFile('/watch/methods/notes.docx', 'untracked');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('methods/x.pdf', 'KX', 'X'));
    init({ trackingStore: store });
    return store;
  }
  const renameToMethods = () => execute({
    type: 'moveFolder',
    payload: { collectionKey: 'METH', oldRelativePath: 'methods', newRelativePath: 'Methods' },
  });
  const TMP = /^\/watch\/methods\.wf-case-\d+$/;

  it('Finder echo: the folder already reads "Methods" on disk → already-moved; no IO, no warning, tracking unchanged', async () => {
    disk.writeFile('/watch/Methods/x.pdf', 'X'); // renamed in Finder
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('methods/x.pdf', 'KX', 'X'));
    init({ trackingStore: store });

    const result = await renameToMethods();

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expectNoMutatingIO();
    expect(getRecent(10)).toEqual([]);
    expect(IOUtils.getChildren).toHaveBeenCalledWith('/watch');
    expect(disk.list()).toEqual(['/watch', '/watch/Methods', '/watch/Methods/x.pdf']);
    expect(store.getCollectionRecord('METH').localPath).toBe('methods');
  });

  it('Zotero-side rename methods → Methods: two renames through a unique temporary sibling; files intact; tracking rewritten', async () => {
    const store = seedMethods();

    const result = await renameToMethods();

    expect(result).toEqual({ ok: true });
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(disk.renames).toHaveLength(2);
    const [[s1, t1], [s2, t2]] = disk.renames;
    expect(s1).toBe('/watch/methods');
    expect(t1).toMatch(TMP);
    expect(s2).toBe(t1);
    expect(t2).toBe('/watch/Methods');
    expect(disk.list()).toEqual(['/watch', '/watch/Methods', '/watch/Methods/notes.docx', '/watch/Methods/x.pdf']);
    expect(store.getCollectionRecord('METH').localPath).toBe('Methods');
    expect(store.getByLocalPath('methods/x.pdf')).toBe(null);
    expect(store.getByLocalPath('Methods/x.pdf')).toMatchObject({ zoteroAttachmentKey: 'KX', canonicalLocalPath: 'Methods/x.pdf' });
    expect(getRecent(10)).toEqual([]);
  });

  it('nested folder (Topics/methods → Topics/Methods): renamed inside its own parent', async () => {
    disk.writeFile('/watch/Topics/methods/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'Topics/methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'METH', oldRelativePath: 'Topics/methods', newRelativePath: 'Topics/Methods' },
    });

    expect(result).toEqual({ ok: true });
    expect(disk.renames[0][1]).toMatch(/^\/watch\/Topics\/methods\.wf-case-\d+$/);
    expect(disk.list()).toEqual(['/watch', '/watch/Topics', '/watch/Topics/Methods', '/watch/Topics/Methods/x.pdf']);
    expect(store.getCollectionRecord('METH').localPath).toBe('Topics/Methods');
  });

  it('step 2 fails → renamed back to the old name; disk and tracking unchanged; IO_ERROR warning', async () => {
    const store = seedMethods();
    const before = disk.list();
    disk.failRenameWhen((src, target) => (target === '/watch/Methods' ? xpcomError(NS.FAILURE) : null));

    const result = await renameToMethods();

    expect(result).toMatchObject({ ok: false, reason: 'move-failed' });
    expect(disk.renames).toHaveLength(2); // there and back
    expect(disk.renames[1]).toEqual([disk.renames[0][1], '/watch/methods']);
    expect(disk.list()).toEqual(before);
    expect(store.getCollectionRecord('METH').localPath).toBe('methods');
    expect(store.getByLocalPath('methods/x.pdf')).toBeTruthy();
    expect(getRecent(1)[0]).toMatchObject({ category: 'io-error', actionType: 'moveFolder', collectionKey: 'METH' });
    expect(getRecent(1)[0].message).toMatch(/keeps its old name/);
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
  });

  it('step 2 AND the rename back fail → the folder stays, intact, at the temporary name; the warning names it', async () => {
    const store = seedMethods();
    disk.failRenameWhen((src, target) => (target === '/watch/Methods' || target === '/watch/methods' ? xpcomError(NS.FAILURE) : null));

    const result = await renameToMethods();

    expect(result).toMatchObject({ ok: false, reason: 'case-rename-incomplete' });
    expect(result.tmpPath).toMatch(TMP);
    expect(disk.read(`${result.tmpPath}/x.pdf`)).toBe('X'); // data intact
    expect(disk.read(`${result.tmpPath}/notes.docx`)).toBe('untracked');
    // F3: tracking follows the folder to its temporary name, so the next scan
    // sees no "rename" (which would rename the Zotero COLLECTION to it).
    const tmpRel = result.tmpPath.slice('/watch/'.length);
    expect(store.getCollectionRecord('METH').localPath).toBe(tmpRel);
    expect(store.getByLocalPath('methods/x.pdf')).toBe(null);
    expect(store.getByLocalPath(`${tmpRel}/x.pdf`)).toMatchObject({ zoteroAttachmentKey: 'KX' });
    const w = getRecent(1)[0];
    expect(w).toMatchObject({ category: 'io-error', reason: 'case-rename-incomplete' });
    expect(w.message).toContain(result.tmpPath);
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
  });

  it('F1: a case-only rename re-keys DESCENDANT collection records to the new letter case', async () => {
    disk.writeFile('/watch/methods/Sub/y.pdf', 'Y');
    const store = seedMethods();
    store.add(createCollectionRecord({ localPath: 'methods/Sub', zoteroCollectionKey: 'SUB', parentCollectionKey: 'METH', state: STATE.CLEAN }));
    store.add(file('methods/Sub/y.pdf', 'KY', 'Y'));

    const result = await renameToMethods();

    expect(result.ok).toBe(true);
    expect(store.getCollectionRecord('METH').localPath).toBe('Methods');
    expect(store.getCollectionRecord('SUB')).toMatchObject({ localPath: 'Methods/Sub', parentCollectionKey: 'METH', state: STATE.CLEAN });
    expect(store.getByLocalPath('Methods/Sub/y.pdf')).toMatchObject({ zoteroAttachmentKey: 'KY' });
  });

  it('the temporary name is already taken → refused before any rename', async () => {
    const store = seedMethods();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
    try {
      disk.mkdir('/watch/methods.wf-case-1700000000000');

      const result = await renameToMethods();

      expect(result).toMatchObject({ ok: false, reason: 'case-rename-no-temp' });
      expect(disk.renames).toEqual([]);
      expect(store.getCollectionRecord('METH').localPath).toBe('methods');
      expect(getRecent(1)[0]).toMatchObject({ category: 'io-error', reason: 'case-rename-no-temp' });
    } finally {
      now.mockRestore();
    }
  });

  it('a third spelling on disk ("METHODS") → refused (destination-exists, caseOnly), no IO', async () => {
    disk.writeFile('/watch/METHODS/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });

    const result = await renameToMethods();

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expectNoMutatingIO();
    expect(getRecent(1)[0].message).toMatch(/letter case/);
  });

  it('a case-SENSITIVE disk holding BOTH "methods" and "Methods" → refused (two folders), nothing nested or renamed', async () => {
    useDisk(); // case-sensitive
    disk.writeFile('/watch/methods/x.pdf', 'X');
    disk.writeFile('/watch/Methods/y.pdf', 'Y');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'METH', state: STATE.CLEAN }));
    init({ trackingStore: store });
    const before = disk.list();

    const result = await renameToMethods();

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(before);
  });

  it('only a PARENT differs in case: already-moved when the parent reads the new way, refused while it still reads the old way', async () => {
    disk.writeFile('/watch/Methods/sub/x.pdf', 'X');
    const store = makeStore();
    store.add(createCollectionRecord({ localPath: 'methods/sub', zoteroCollectionKey: 'SUB', state: STATE.CLEAN }));
    init({ trackingStore: store });
    const moveSub = () => execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB', oldRelativePath: 'methods/sub', newRelativePath: 'Methods/sub' },
    });

    expect(await moveSub()).toEqual({ ok: false, reason: 'already-moved' });
    expect(getRecent(10)).toEqual([]);

    useDisk({ caseInsensitive: true });
    disk.writeFile('/watch/methods/sub/x.pdf', 'X');
    const refused = await moveSub();
    expect(refused).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true, caseDetail: 'parent' });
    expectNoMutatingIO();
    expect(getRecent(1)[0].message).toMatch(/parent folder/);
  });

  it('moveItem — Finder echo of a file renamed paper.pdf → Paper.pdf: already-moved, no IO, no warning', async () => {
    disk.writeFile('/watch/A/Paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'A/Paper.pdf' },
    });

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expectNoMutatingIO();
    expect(getRecent(10)).toEqual([]);
  });

  it('moveItem — a genuine case-only FILE rename stays refused (destination-exists, caseOnly), no IO', async () => {
    disk.writeFile('/watch/A/paper.pdf', 'X-bytes');
    const store = makeStore();
    store.add(file('A/paper.pdf', 'ATTX', 'X-bytes'));
    init({ trackingStore: store });

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'ATTX', oldCanonicalPath: 'A/paper.pdf', newCanonicalPath: 'A/Paper.pdf' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expectNoMutatingIO();
    expect(disk.list()).toEqual(['/watch', '/watch/A', '/watch/A/paper.pdf']);
    expect(getRecent(1)[0]).toMatchObject({ category: 'conflict-blocked', attachmentKey: 'ATTX' });
    expect(getRecent(1)[0].message).toMatch(/letter case/);
  });
});

// ─── MS-11: case-only collection renames through the real collectionWatcher ─

describe('MS-11: case-only collection renames (real collectionWatcher + awaiting notifier, case-insensitive disk)', () => {
  beforeEach(() => {
    useCollectionRegistry();
    useAwaitingNotifier();
    useDisk({ caseInsensitive: true });
  });

  afterEach(() => {
    collectionWatcher.stop();
  });

  const installs = [
    { label: 'legacy single-root install', mappingId: 'legacy', prefs: { sourcePath: '/watch', scopeMode: 'library', mode: 'mode2' } },
    {
      label: 'folder-list install (minted mapping id)',
      mappingId: 'cc661a73',
      prefs: {
        sourcePath: '/elsewhere', mode: 'mode2', watchMappingsMulti: true,
        watchMappings: JSON.stringify([{ id: 'cc661a73', sourcePath: '/watch', scopeMode: 'library', syncRootLibraryID: 1 }]),
      },
    },
  ];

  for (const install of installs) {
    it(`(${install.label}) Finder rename methods → Methods: the plugin's own modify echo raises NO warning and touches nothing`, async () => {
      prefs = install.prefs;
      const m = install.mappingId;
      disk.writeFile('/watch/Methods/paper-a.pdf', 'A'); // the user's Finder rename
      disk.writeFile('/watch/Methods/notes.docx', 'untracked');
      const store = makeStore();
      store.add(createCollectionRecord({ mappingId: m, localPath: 'methods', zoteroCollectionKey: 'METHKEY1', state: STATE.CLEAN }));
      store.add(file('methods/paper-a.pdf', 'ATTA0001', 'A', { mappingId: m }));
      const coll = new FakeCollection({ id: 11, key: 'METHKEY1', name: 'methods' });
      init({ trackingStore: store });
      collectionWatcher.start({ _trackingStore: store });
      const diskAfterRename = disk.list();

      // watchFolder._renameTrackedCollection, step 1 (the echo arrives inside the save).
      coll.name = 'Methods';
      await coll.saveTx();

      expect(debugLines().some((l) => l.includes('collectionWatcher emit moveFolder') && l.includes('"newRelativePath":"Methods"'))).toBe(true);
      expect(getRecent(10)).toEqual([]);
      expectNoMutatingIO();
      expect(disk.list()).toEqual(diskAfterRename);
      expect(store.getCollectionRecord('METHKEY1').localPath).toBe('methods'); // the sweep re-keys it next
    });

    it(`(${install.label}) Zotero rename methods → Methods: the folder follows (two-step), untracked files intact, tracking re-keyed`, async () => {
      prefs = install.prefs;
      const m = install.mappingId;
      disk.writeFile('/watch/methods/paper-a.pdf', 'A');
      disk.writeFile('/watch/methods/notes.docx', 'untracked');
      const store = makeStore();
      store.add(createCollectionRecord({ mappingId: m, localPath: 'methods', zoteroCollectionKey: 'METHKEY1', state: STATE.CLEAN }));
      store.add(file('methods/paper-a.pdf', 'ATTA0001', 'A', { mappingId: m }));
      const coll = new FakeCollection({ id: 11, key: 'METHKEY1', name: 'methods' });
      init({ trackingStore: store });
      collectionWatcher.start({ _trackingStore: store });

      coll.name = 'Methods';
      await coll.saveTx();

      expect(getRecent(10)).toEqual([]);
      expect(IOUtils.move).not.toHaveBeenCalled();
      expect(IOUtils.copy).not.toHaveBeenCalled();
      expect(IOUtils.remove).not.toHaveBeenCalled();
      expect(disk.renames).toHaveLength(2);
      expect(disk.list()).toEqual(['/watch', '/watch/Methods', '/watch/Methods/notes.docx', '/watch/Methods/paper-a.pdf']);
      expect(store.getCollectionRecord('METHKEY1').localPath).toBe('Methods');
      expect(store.getByLocalPath('Methods/paper-a.pdf', m).zoteroAttachmentKey).toBe('ATTA0001');
    });
  }
});
