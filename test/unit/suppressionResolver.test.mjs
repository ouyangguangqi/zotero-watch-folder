/**
 * Unit tests for content/suppressionResolver.mjs (v2.1 Phase B).
 *
 * Covers:
 *   UT-801 listSuppressed returns only OUT_OF_SCOPE_SUPPRESSED file records
 *   UT-802 resolve rejects invalid record / unknown action
 *   UT-803 REINSTATE adds parent to sync root, flips state, restores membership
 *   UT-804 REINSTATE falls back to attachment item when no parent
 *   UT-805 REINSTATE returns attachment-missing when lookup fails
 *   UT-806 KEEP_LOCAL flips state to USER_DETACHED (file stays on disk)
 *   UT-807 TRASH moves to OS trash + tombstones + removes record (platform WITH an OS trash)
 *   UT-808 TRASH IO failure returns io-error and does not tombstone
 *   UT-814 TRASH on Gecko 140 (no nsIFile.moveToTrash): file KEPT, clear message, no TypeError
 *   UT-809 MOVE_OUTSIDE requires targetDir
 *   UT-810 MOVE_OUTSIDE happy path moves file + tombstones
 *   UT-811 MOVE_OUTSIDE is fail-closed: no copy fallback, refuses an existing destination
 *   UT-812 (scanner re-import-loop guard via hasPath — file-level)
 *   UT-813 listSuppressedCollections + uninitialized-store tolerance
 *   UT-820 resolveCollection REINSTATE creates Zotero collection, updates record
 *   UT-821 resolveCollection KEEP_LOCAL flips collection to USER_DETACHED
 *   UT-822 resolveCollection TRASH moves folder to OS trash + drops record/children;
 *          on Gecko 140 the folder + records are KEPT
 *   UT-823 resolveCollection MOVE_OUTSIDE recursive move; fail-closed (no copy fallback,
 *          refuses an existing destination)
 *   UT-824 resolveConflict RESTAMP_BASELINE re-hashes + state=CLEAN
 *   UT-825 resolveConflict DISCARD_LOCAL copies attachment file, re-hashes
 *   UT-826 resolveConflict PAUSE_SYNC flips to USER_DETACHED
 *   UT-827 rollback on save() failure restores state + reports warning
 *   UT-840 (3.1.1, ZW311-DS-01) DISCARD_LOCAL refuses a linked file / a self-copy
 *          (Gecko's IOUtils.copy(p, p) truncates p to 0 bytes); canDiscardLocal
 *   UT-841 (3.1.1, ZW311-DS-02) folder moves are ONE atomic nsIFile.renameTo — never
 *          IOUtils.move/copy/remove; a cross-volume refusal keeps the folder
 *   UT-842 (3.1.1, ZW311-DS-04) every resolution resolves its record's OWN watch
 *          folder (per mappingId), never the stale legacy sourcePath scalar
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../content/utils.mjs', async () => {
  const actual = await vi.importActual('../../content/utils.mjs');
  return {
    ...actual,
    getPref: vi.fn((key) => ({ sourcePath: '/watch' }[key])),
  };
});
vi.mock('../../content/canonicalPath.mjs', async () => {
  const actual = await vi.importActual('../../content/canonicalPath.mjs');
  return {
    ...actual,
    resolveSyncRoot: vi.fn(),
    relativePathToCollection: vi.fn(async () => ({ id: 1, key: 'COL1' })),
  };
});

import * as suppressionResolver from '../../content/suppressionResolver.mjs';
import {
  resolve,
  resolveCollection,
  resolveConflict,
  listSuppressed,
  listMissing,
  stopTrackingMissing,
  isOSTrashAvailable,
  listTrashedFolders,
  restoreTrashedFolder,
  RESOLUTION_ACTION,
  COLLECTION_RESOLUTION_ACTION,
  CONFLICT_RESOLUTION_ACTION,
} from '../../content/suppressionResolver.mjs';
import {
  TrackingStore,
  createFileRecord,
  createCollectionRecord,
  STATE,
} from '../../content/trackingStore.mjs';
import * as warningSink from '../../content/warningSink.mjs';
import * as utils from '../../content/utils.mjs';
import * as canonicalPathMod from '../../content/canonicalPath.mjs';

async function makeStore() {
  const store = new TrackingStore();
  store.dataFile = '/tmp/x.json';
  store._initialized = true;
  return store;
}

const SYNC_ROOT_INFO = {
  collection: { id: 100, key: 'ROOT1', name: 'Inbox', libraryID: 1 },
  libraryID: 1,
};

// Lexical stand-in for PathUtils.normalize (absent from the shared gecko mocks):
// collapses duplicate separators and '.', resolves '..'. Real Gecko uses
// realpath() on Unix (resolves symlinks, throws for a missing path) — UT-840
// covers that throwing case explicitly.
function lexicalNormalize(p) {
  const out = [];
  for (const seg of String(p).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return '/' + out.join('/');
}

// nsIFile stand-in WITH renameTo (ZW311-DS-02). Every created instance is kept
// so a test can see which path was renamed where. `renameImpl(file, parent,
// name)` may throw to emulate a refused rename.
function useRenameComponents(renameImpl) {
  const files = [];
  globalThis.Components = {
    classes: {
      '@mozilla.org/file/local;1': {
        createInstance: vi.fn(() => {
          const f = { path: null };
          f.initWithPath = vi.fn((p) => { f.path = p; });
          f.renameTo = vi.fn((parent, name) => (renameImpl ? renameImpl(f, parent, name) : undefined));
          files.push(f);
          return f;
        }),
      },
    },
    interfaces: { nsIFile: {} },
  };
  return files;
}

function renameCalls(files) {
  return files
    .filter((f) => f.renameTo.mock.calls.length > 0)
    .map((f) => ({
      from: f.path,
      toParent: f.renameTo.mock.calls[0][0] && f.renameTo.mock.calls[0][0].path,
      toName: f.renameTo.mock.calls[0][1],
    }));
}

// What XPConnect throws when nsIFile.renameTo crosses volumes: Gecko maps
// EXDEV (Unix) / ERROR_NOT_SAME_DEVICE (Windows) to NS_ERROR_FILE_ACCESS_DENIED.
function xpcomAccessDenied() {
  const e = new Error('Component returned failure code: 0x80520015 (NS_ERROR_FILE_ACCESS_DENIED) [nsIFile.renameTo]');
  e.name = 'NS_ERROR_FILE_ACCESS_DENIED';
  e.result = 0x80520015;
  return e;
}

function xpcomNotFound() {
  const e = new Error('Component returned failure code: 0x80520012 (NS_ERROR_FILE_NOT_FOUND) [nsIFile.renameTo]');
  e.name = 'NS_ERROR_FILE_NOT_FOUND';
  e.result = 0x80520012;
  return e;
}

function usePrefs(prefs) {
  utils.getPref.mockImplementation((key) => prefs[key]);
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: single-root install (folder-list gate OFF) watching /watch.
  usePrefs({ sourcePath: '/watch' });
  PathUtils.normalize = vi.fn((p) => lexicalNormalize(p));
  Zotero.debug = vi.fn();
  Zotero.logError = vi.fn();
  Zotero.DB = { executeTransaction: vi.fn(async (fn) => fn()) };
  Zotero.Items = { get: vi.fn(), getByLibraryAndKeyAsync: vi.fn() };
  IOUtils.exists = vi.fn(async () => true);
  IOUtils.move = vi.fn(async () => {});
  IOUtils.copy = vi.fn(async () => {});
  IOUtils.remove = vi.fn(async () => {});
  IOUtils.writeJSON = vi.fn(async () => {});
  // _moveToOSTrash uses Components.classes; this default fakes a platform
  // WITH nsIFile.moveToTrash. Real Gecko 115/140 (Zotero 7–10) has none —
  // see useGecko140Components / UT-814 for that (fail-closed) case.
  globalThis.Components = {
    classes: {
      '@mozilla.org/file/local;1': {
        createInstance: vi.fn(() => ({
          initWithPath: vi.fn(),
          moveToTrash: vi.fn(),
        })),
      },
    },
    interfaces: { nsIFile: {} },
  };
});

// Gecko 115/140 (Zotero 7–10): nsIFile exists but has NO moveToTrash.
function useGecko140Components() {
  globalThis.Components = {
    classes: {
      '@mozilla.org/file/local;1': {
        createInstance: vi.fn(() => ({ initWithPath: vi.fn() })),
      },
    },
    interfaces: { nsIFile: {} },
  };
}

// ─── UT-801 ────────────────────────────────────────────────────────────────

describe('UT-801: listSuppressed filters by state', () => {
  it('returns only file records with state OUT_OF_SCOPE_SUPPRESSED', async () => {
    const store = await makeStore();
    store.add(createFileRecord({ localPath: 'a.pdf', zoteroAttachmentKey: 'A', state: STATE.CLEAN }));
    store.add(createFileRecord({ localPath: 'b.pdf', zoteroAttachmentKey: 'B', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    store.add(createFileRecord({ localPath: 'c.pdf', zoteroAttachmentKey: 'C', state: STATE.USER_DETACHED }));
    store.add(createFileRecord({ localPath: 'd.pdf', zoteroAttachmentKey: 'D', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    const list = listSuppressed(store);
    expect(list.map((r) => r.zoteroAttachmentKey).sort()).toEqual(['B', 'D']);
  });
});

// ─── UT-802 ────────────────────────────────────────────────────────────────

describe('UT-802: resolve rejects invalid input', () => {
  it('rejects null record / wrong type', async () => {
    expect((await resolve(null, RESOLUTION_ACTION.TRASH, { store: await makeStore() })).reason).toBe('invalid-record');
    expect((await resolve({ type: 'collection' }, RESOLUTION_ACTION.TRASH, { store: await makeStore() })).reason).toBe('invalid-record');
  });

  it('rejects unknown action', async () => {
    const store = await makeStore();
    const rec = createFileRecord({ localPath: 'a.pdf', zoteroAttachmentKey: 'A', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);
    const r = await resolve(rec, 'eat-it', { store });
    expect(r.reason).toBe('unknown-action');
  });
});

// ─── UT-803 ────────────────────────────────────────────────────────────────

describe('UT-803: REINSTATE happy path', () => {
  it('adds parent to sync root, flips state to CLEAN, restores membership', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'ATT1',
      canonicalCollectionKey: null,
      collectionMembershipKeys: [],
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);

    const parent = {
      id: 700, key: 'PARENT',
      addToCollection: vi.fn(),
      save: vi.fn(async () => {}),
    };
    const attachment = { id: 701, key: 'ATT1', parentItemID: 700 };
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(attachment);
    Zotero.Items.get.mockReturnValue(parent);

    const result = await resolve(rec, RESOLUTION_ACTION.REINSTATE, { store, syncRoot: SYNC_ROOT_INFO });
    expect(result.ok).toBe(true);
    expect(parent.addToCollection).toHaveBeenCalledWith(100);
    const updated = store.getByLocalPath('a.pdf');
    expect(updated.state).toBe(STATE.CLEAN);
    expect(updated.canonicalCollectionKey).toBe('ROOT1');
    expect(updated.collectionMembershipKeys).toEqual(['ROOT1']);
  });
});

// ─── UT-804 ────────────────────────────────────────────────────────────────

describe('UT-804: REINSTATE on standalone attachment', () => {
  it('uses the attachment itself when no parent', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'ATT1', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    const attachment = {
      id: 800, key: 'ATT1', parentItemID: null,
      addToCollection: vi.fn(),
      save: vi.fn(async () => {}),
    };
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(attachment);

    const result = await resolve(rec, RESOLUTION_ACTION.REINSTATE, { store, syncRoot: SYNC_ROOT_INFO });
    expect(result.ok).toBe(true);
    expect(attachment.addToCollection).toHaveBeenCalledWith(100);
  });
});

// ─── UT-805 ────────────────────────────────────────────────────────────────

describe('UT-805: REINSTATE when attachment cannot be looked up', () => {
  it('returns attachment-missing', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'GONE', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(null);
    const result = await resolve(rec, RESOLUTION_ACTION.REINSTATE, { store, syncRoot: SYNC_ROOT_INFO });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('attachment-missing');
  });
});

// ─── UT-806 ────────────────────────────────────────────────────────────────

describe('UT-806: KEEP_LOCAL', () => {
  it('flips state to USER_DETACHED without touching disk', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    const result = await resolve(rec, RESOLUTION_ACTION.KEEP_LOCAL, { store });
    expect(result.ok).toBe(true);
    expect(store.getByLocalPath('a.pdf').state).toBe(STATE.USER_DETACHED);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
  });
});

// ─── UT-807 ────────────────────────────────────────────────────────────────

describe('UT-807: TRASH', () => {
  it('moves to OS trash, drops record, adds tombstone', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', canonicalLocalPath: 'a.pdf',
      zoteroAttachmentKey: 'A', zoteroItemKey: 'PA',
      lastSyncedHash: 'h1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);

    const fakeFile = { initWithPath: vi.fn(), moveToTrash: vi.fn() };
    Components.classes['@mozilla.org/file/local;1'].createInstance.mockReturnValue(fakeFile);

    const result = await resolve(rec, RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(true);
    expect(fakeFile.initWithPath).toHaveBeenCalledWith('/watch/a.pdf');
    expect(fakeFile.moveToTrash).toHaveBeenCalled();
    expect(store.getByLocalPath('a.pdf')).toBe(null);
    const tombstones = store.getAllOfType('tombstone');
    expect(tombstones.length).toBe(1);
    expect(tombstones[0].zoteroAttachmentKey).toBe('A');
    expect(tombstones[0].originalHash).toBe('h1');
    expect(tombstones[0].deletedFrom).toBe('local');
  });
});

// ─── UT-808 ────────────────────────────────────────────────────────────────

describe('UT-808: TRASH on failed OS trash', () => {
  it('returns io-error and leaves the record intact', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    const fakeFile = {
      initWithPath: vi.fn(),
      moveToTrash: vi.fn(() => { throw new Error('EPERM'); }),
    };
    Components.classes['@mozilla.org/file/local;1'].createInstance.mockReturnValue(fakeFile);

    const result = await resolve(rec, RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('io-error');
    expect(store.getByLocalPath('a.pdf')).toBeTruthy();
    expect(store.getAllOfType('tombstone').length).toBe(0);
  });
});

// ─── UT-814 (3.1.1, WF10-UI-01 / IM-1) ─────────────────────────────────────

describe('UT-814: TRASH without an OS-trash API (Gecko 140) is fail-closed', () => {
  it('isOSTrashAvailable() is false on Gecko 140, without XPCOM, or when createInstance throws', () => {
    useGecko140Components();
    expect(isOSTrashAvailable()).toBe(false);
    globalThis.Components = undefined;
    expect(isOSTrashAvailable()).toBe(false);
    globalThis.Components = {
      classes: { '@mozilla.org/file/local;1': { createInstance: vi.fn(() => { throw new Error('boom'); }) } },
      interfaces: { nsIFile: {} },
    };
    expect(isOSTrashAvailable()).toBe(false);
  });

  it('isOSTrashAvailable() is true only when nsIFile exposes moveToTrash', () => {
    // Default beforeEach fake = a platform WITH moveToTrash.
    expect(isOSTrashAvailable()).toBe(true);
  });

  it('TRASH keeps the file + record, returns a clear os-trash-unavailable error (no TypeError, no delete)', async () => {
    useGecko140Components();
    const reportSpy = vi.spyOn(warningSink, 'report');
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', canonicalLocalPath: 'a.pdf', zoteroAttachmentKey: 'A',
      lastSyncedHash: 'h1', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);

    const result = await resolve(rec, RESOLUTION_ACTION.TRASH, { store });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('os-trash-unavailable');
    expect(result.error).toMatch(/cannot move files or folders to the system trash/);
    expect(result.error).not.toMatch(/is not a function/);
    // File untouched on disk; record + state unchanged; no tombstone.
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(store.getByLocalPath('a.pdf').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
    expect(store.getAllOfType('tombstone').length).toBe(0);
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'suppression-trash', reason: 'os-trash-unavailable', path: 'a.pdf',
    }));
    reportSpy.mockRestore();
  });
});

// ─── UT-809 ────────────────────────────────────────────────────────────────

describe('UT-809: MOVE_OUTSIDE requires targetDir', () => {
  it('rejects when no targetDir provided', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    const result = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no-target-dir');
  });
});

// ─── UT-810 ────────────────────────────────────────────────────────────────

describe('UT-810: MOVE_OUTSIDE happy path', () => {
  it('moves the file, removes the record, adds a tombstone', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'Methods/p.pdf', canonicalLocalPath: 'Methods/p.pdf',
      zoteroAttachmentKey: 'A', lastSyncedHash: 'h1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    // Source exists in the watch folder; nothing at the destination yet.
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const result = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/home/user/Archive' });
    expect(result.ok).toBe(true);
    expect(IOUtils.move).toHaveBeenCalledWith('/watch/Methods/p.pdf', '/home/user/Archive/p.pdf', { noOverwrite: true });
    expect(store.getByLocalPath('Methods/p.pdf')).toBe(null);
    expect(store.getAllOfType('tombstone').length).toBe(1);
  });
});

// ─── UT-812 (re-import-loop guard) ─────────────────────────────────────────

describe('UT-812: scanner re-import-loop guard', () => {
  it('hasPath returns true for OUT_OF_SCOPE_SUPPRESSED records so the scanner skips them', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'Methods/p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    expect(store.hasPath('Methods/p.pdf')).toBe(true);
    expect(store.getByLocalPath('Methods/p.pdf').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
  });

  it('hasPath also returns true for USER_DETACHED records (post-keep-local)', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A',
      state: STATE.USER_DETACHED,
    }));
    expect(store.hasPath('a.pdf')).toBe(true);
  });
});

// ─── UT-813 (review fix) ───────────────────────────────────────────────────

describe('UT-813: listSuppressedCollections + uninitialized-store tolerance', () => {
  it('returns suppressed CollectionRecords via listSuppressedCollections', async () => {
    const { listSuppressedCollections } = await import('../../content/suppressionResolver.mjs');
    const { createCollectionRecord } = await import('../../content/trackingStore.mjs');
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'A', zoteroCollectionKey: 'A', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createCollectionRecord({
      localPath: 'B', zoteroCollectionKey: 'B', state: STATE.CLEAN,
    }));
    const got = listSuppressedCollections(store);
    expect(got.map((r) => r.zoteroCollectionKey)).toEqual(['A']);
  });

  it('listSuppressed tolerates an uninitialized store (returns [])', async () => {
    const { listSuppressed } = await import('../../content/suppressionResolver.mjs');
    const { TrackingStore } = await import('../../content/trackingStore.mjs');
    const store = new TrackingStore();
    // Deliberately NOT initialized — getSuppressedFiles would throw.
    expect(listSuppressed(store)).toEqual([]);
  });
});

// ─── UT-811 ────────────────────────────────────────────────────────────────

describe('UT-811: MOVE_OUTSIDE is fail-closed (no copy fallback, never clobbers)', () => {
  it('move failure → io-error; no copy+remove fallback; nothing removed; record kept', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    IOUtils.move.mockRejectedValueOnce(new Error('EXDEV'));
    const result = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/elsewhere' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('io-error');
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled(); // neither the source nor dst
    expect(store.getByLocalPath('p.pdf')).toBeTruthy(); // record kept
    expect(store.getAllOfType('tombstone').length).toBe(0);
  });

  it('pre-existing destination → refused BEFORE any move: the user\'s file is never overwritten or removed', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    // A different file already lives at /elsewhere/p.pdf.
    IOUtils.exists.mockImplementation(async (p) => p === '/watch/p.pdf' || p === '/elsewhere/p.pdf');
    const result = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/elsewhere' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('destination-exists');
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(store.getByLocalPath('p.pdf').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
    expect(store.getAllOfType('tombstone').length).toBe(0);
  });

  it('an exists() error on the destination counts as occupied → refused', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    IOUtils.exists.mockImplementation(async (p) => {
      if (p === '/elsewhere/p.pdf') throw new Error('EACCES');
      return true;
    });
    const result = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/elsewhere' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('destination-exists');
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
  });
});

// ─── UT-820: resolveCollection REINSTATE ───────────────────────────────────

describe('UT-820: resolveCollection REINSTATE', () => {
  it('creates a new Zotero collection, updates record with new key + state=CLEAN', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Methods/Sub', zoteroCollectionKey: 'OLD1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));

    // Old key no longer resolves to a live collection.
    Zotero.Collections.getByLibraryAndKeyAsync = vi.fn(async () => null);
    const created = { id: 999, key: 'NEW1', name: '', libraryID: 1, save: vi.fn(async () => {}) };
    globalThis.Zotero.Collection = vi.fn(function () {
      Object.assign(this, created);
      created.save = this.save = vi.fn(async () => { this.key = 'NEW1'; });
      return this;
    });

    const rec = store.getCollectionRecord('OLD1');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.REINSTATE, {
      store, syncRoot: SYNC_ROOT_INFO,
    });
    expect(result.ok).toBe(true);
    expect(store.getCollectionRecord('OLD1')).toBe(null);
    const fresh = store.getCollectionRecord('NEW1');
    expect(fresh).toBeTruthy();
    expect(fresh.state).toBe(STATE.CLEAN);
    expect(fresh.parentCollectionKey).toBe('ROOT1');
  });

  it('re-links when the old key still resolves (user re-created in Zotero)', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Methods/Sub', zoteroCollectionKey: 'OLD1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    const live = { id: 42, key: 'OLD1', name: 'Sub' };
    Zotero.Collections.getByLibraryAndKeyAsync = vi.fn(async () => live);
    const ctorSpy = vi.fn();
    globalThis.Zotero.Collection = vi.fn(function () { ctorSpy(); });

    const rec = store.getCollectionRecord('OLD1');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.REINSTATE, {
      store, syncRoot: SYNC_ROOT_INFO,
    });
    expect(result.ok).toBe(true);
    expect(ctorSpy).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('OLD1').state).toBe(STATE.CLEAN);
  });
});

// ─── UT-821: resolveCollection KEEP_LOCAL ──────────────────────────────────

describe('UT-821: resolveCollection KEEP_LOCAL', () => {
  it('flips collection state to USER_DETACHED, folder untouched', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.KEEP_LOCAL, { store });
    expect(result.ok).toBe(true);
    expect(store.getCollectionRecord('CK').state).toBe(STATE.USER_DETACHED);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
  });
});

// ─── UT-822: resolveCollection TRASH ───────────────────────────────────────

describe('UT-822: resolveCollection TRASH', () => {
  it('moves folder to OS trash, removes collection + child file records', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    // Two files under that folder + one outside.
    store.add(createFileRecord({
      localPath: 'Topic/a.pdf', zoteroAttachmentKey: 'A1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createFileRecord({
      localPath: 'Topic/sub/b.pdf', zoteroAttachmentKey: 'A2',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createFileRecord({
      localPath: 'Other/c.pdf', zoteroAttachmentKey: 'A3', state: STATE.CLEAN,
    }));

    const fakeFile = { initWithPath: vi.fn(), moveToTrash: vi.fn() };
    Components.classes['@mozilla.org/file/local;1'].createInstance.mockReturnValue(fakeFile);

    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(true);
    expect(fakeFile.initWithPath).toHaveBeenCalledWith('/watch/Topic');
    expect(fakeFile.moveToTrash).toHaveBeenCalled();
    expect(store.getCollectionRecord('CK')).toBe(null);
    expect(store.getByLocalPath('Topic/a.pdf')).toBe(null);
    expect(store.getByLocalPath('Topic/sub/b.pdf')).toBe(null);
    expect(store.getByLocalPath('Other/c.pdf')).toBeTruthy();
  });

  it('returns io-error when nsIFile.moveToTrash throws', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    const fakeFile = {
      initWithPath: vi.fn(),
      moveToTrash: vi.fn(() => { throw new Error('EPERM'); }),
    };
    Components.classes['@mozilla.org/file/local;1'].createInstance.mockReturnValue(fakeFile);
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('io-error');
    expect(store.getCollectionRecord('CK')).toBeTruthy();
  });

  it('Gecko 140 (no moveToTrash): folder + collection/child records KEPT, clear message, no delete', async () => {
    useGecko140Components();
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createFileRecord({
      localPath: 'Topic/a.pdf', zoteroAttachmentKey: 'A1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('os-trash-unavailable');
    expect(result.error).toMatch(/nothing was moved or deleted/);
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
    expect(store.getByLocalPath('Topic/a.pdf')).toBeTruthy();
  });
});

// ─── UT-823: resolveCollection MOVE_OUTSIDE ────────────────────────────────

describe('UT-823: resolveCollection MOVE_OUTSIDE', () => {
  it('rejects when no targetDir', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no-target-dir');
  });

  it('ONE atomic renameTo (never IOUtils.move/copy/remove) + drops collection + child records', async () => {
    const files = useRenameComponents();
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createFileRecord({
      localPath: 'Topic/a.pdf', zoteroAttachmentKey: 'A1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/elsewhere',
    });
    expect(result.ok).toBe(true);
    expect(renameCalls(files)).toEqual([{ from: '/watch/Topic', toParent: '/elsewhere', toName: 'Topic' }]);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK')).toBe(null);
    expect(store.getByLocalPath('Topic/a.pdf')).toBe(null);
  });

  it('rename failure → io-error; no copy/remove fallback; records kept', async () => {
    const files = useRenameComponents(() => { throw xpcomNotFound(); });
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/elsewhere',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('io-error');
    expect(renameCalls(files)).toHaveLength(1);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK')).toBeTruthy();
  });

  it('pre-existing destination folder → refused before any move; it is never removed', async () => {
    const files = useRenameComponents();
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    // The user already has an unrelated /elsewhere/Topic folder.
    IOUtils.exists.mockResolvedValue(true);
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/elsewhere',
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('destination-exists');
    // renameTo does not refuse an existing destination by itself (rename(2)
    // replaces an empty dir) — the read-only pre-check must stop it first.
    expect(renameCalls(files)).toHaveLength(0);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
  });
});

// ─── UT-824: resolveConflict RESTAMP_BASELINE ──────────────────────────────

describe('UT-824: resolveConflict RESTAMP_BASELINE', () => {
  it('re-hashes file, sets lastSyncedHash + state=CLEAN', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      lastSyncedHash: 'OLDHASH', state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    IOUtils.exists.mockResolvedValue(true);
    // getFileHash uses IOUtils.read + crypto.subtle.digest (16-byte fake) →
    // deterministic hash from geckoMocks; sufficient for assertion.
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.RESTAMP_BASELINE, { store });
    expect(result.ok).toBe(true);
    const updated = store.getByLocalPath('p.pdf');
    expect(updated.state).toBe(STATE.CLEAN);
    expect(updated.lastSyncedHash).not.toBe('OLDHASH');
    expect(updated.lastSyncedHash).toBeTruthy();
  });

  it('returns missing-file when the file is gone on disk', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'gone.pdf', zoteroAttachmentKey: 'A',
      lastSyncedHash: 'H', state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    IOUtils.exists.mockResolvedValue(false);
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.RESTAMP_BASELINE, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('missing-file');
    expect(store.getByLocalPath('gone.pdf').state).toBe(STATE.CONFLICT_BLOCKED);
  });
});

// ─── UT-825: resolveConflict DISCARD_LOCAL ─────────────────────────────────

describe('UT-825: resolveConflict DISCARD_LOCAL', () => {
  it('copies attachment file over local, re-hashes, flips to CLEAN', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'ATT1',
      lastSyncedHash: 'OLDHASH', state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    const attachment = {
      id: 5, key: 'ATT1',
      getFilePathAsync: vi.fn(async () => '/zotero/store/ATT1/p.pdf'),
    };
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(attachment);
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, {
      store, syncRoot: SYNC_ROOT_INFO,
    });
    expect(result.ok).toBe(true);
    expect(IOUtils.copy).toHaveBeenCalledWith('/zotero/store/ATT1/p.pdf', '/watch/p.pdf');
    const updated = store.getByLocalPath('p.pdf');
    expect(updated.state).toBe(STATE.CLEAN);
    expect(updated.lastSyncedHash).toBeTruthy();
    expect(updated.lastSyncedHash).not.toBe('OLDHASH');
  });

  it('returns attachment-missing when the attachment lookup yields nothing', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'GONE',
      state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(null);
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, {
      store, syncRoot: SYNC_ROOT_INFO,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('attachment-missing');
  });

  it('returns attachment-missing when getFilePathAsync returns nothing', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'A', getFilePathAsync: vi.fn(async () => null),
    });
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, {
      store, syncRoot: SYNC_ROOT_INFO,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('attachment-missing');
  });
});

// ─── UT-826: resolveConflict PAUSE_SYNC ────────────────────────────────────

describe('UT-826: resolveConflict PAUSE_SYNC', () => {
  it('flips state to USER_DETACHED', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'A',
      state: STATE.CONFLICT_BLOCKED,
    });
    store.add(rec);
    const result = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.PAUSE_SYNC, { store });
    expect(result.ok).toBe(true);
    expect(store.getByLocalPath('p.pdf').state).toBe(STATE.USER_DETACHED);
  });
});

// ─── UT-827: rollback on save() failure ────────────────────────────────────

describe('UT-827: rollback on save() failure', () => {
  it('_keepLocal: restores state + reports warning when save throws', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);

    const reportSpy = vi.spyOn(warningSink, 'report');
    const originalState = rec.state;
    store.save = vi.fn(async () => { throw new Error('EROFS'); });

    const result = await resolve(rec, RESOLUTION_ACTION.KEEP_LOCAL, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('save-failed');
    expect(result.error).toMatch(/EROFS/);
    // Tracking-store state must have been restored.
    expect(store.getByLocalPath('a.pdf').state).toBe(originalState);
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({
      category: 'io-error',
      actionType: 'suppression-save',
    }));
    reportSpy.mockRestore();
  });

  it('_trash: restores tombstone+record when save throws after FS move', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'a.pdf', zoteroAttachmentKey: 'A',
      lastSyncedHash: 'h', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    store.save = vi.fn(async () => { throw new Error('EROFS'); });
    const result = await resolve(rec, RESOLUTION_ACTION.TRASH, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('save-failed');
    // The tracking-store mutations must be rolled back even though the
    // file is already gone from disk.
    expect(store.getByLocalPath('a.pdf')).toBeTruthy();
    expect(store.getAllOfType('tombstone').length).toBe(0);
  });

  it('resolveCollection _keepLocalCollection: restores state on save failure', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.save = vi.fn(async () => { throw new Error('EROFS'); });
    const rec = store.getCollectionRecord('CK');
    const result = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.KEEP_LOCAL, { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('save-failed');
    expect(store.getCollectionRecord('CK').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
  });
});

// ─── UT-830/831: listTrashedFolders + restoreTrashedFolder (v2.2 Track D) ───

describe('UT-830: listTrashedFolders', () => {
  let listTrashedFolders;
  beforeEach(async () => {
    const mod = await import('../../content/suppressionResolver.mjs');
    listTrashedFolders = mod.listTrashedFolders;
    globalThis.IOUtils.exists = vi.fn(async () => true);
    globalThis.IOUtils.getChildren = vi.fn(async () => []);
    globalThis.IOUtils.stat = vi.fn(async () => ({ type: 'directory' }));
  });

  it('returns [] when watchRoot is unset', async () => {
    const res = await listTrashedFolders({ watchRoot: '' });
    expect(res).toEqual([]);
  });

  it('returns [] when plugin trash dir does not exist', async () => {
    globalThis.IOUtils.exists = vi.fn(async () => false);
    const res = await listTrashedFolders({ watchRoot: '/watch' });
    expect(res).toEqual([]);
  });

  it('lists directories (skipping files), stripping timestamp collision suffix into originalName', async () => {
    globalThis.IOUtils.getChildren = vi.fn(async () => [
      '/watch/.zotero-watch-trash/Methods',
      '/watch/.zotero-watch-trash/Methods.1779671312304',
      '/watch/.zotero-watch-trash/loose-file.pdf',
    ]);
    globalThis.IOUtils.stat = vi.fn(async (p) => ({
      type: p.endsWith('.pdf') ? 'regular' : 'directory',
    }));

    const res = await listTrashedFolders({ watchRoot: '/watch' });
    const names = res.map(e => e.name).sort();
    expect(names).toEqual(['Methods', 'Methods.1779671312304']);
    const suffixed = res.find(e => e.name === 'Methods.1779671312304');
    expect(suffixed.originalName).toBe('Methods');
    const plain = res.find(e => e.name === 'Methods');
    expect(plain.originalName).toBe('Methods');
  });
});

describe('UT-831: restoreTrashedFolder', () => {
  let restoreTrashedFolder;
  let canonicalPath;
  let files;
  beforeEach(async () => {
    const mod = await import('../../content/suppressionResolver.mjs');
    restoreTrashedFolder = mod.restoreTrashedFolder;
    canonicalPath = await import('../../content/canonicalPath.mjs');
    canonicalPath.relativePathToCollection.mockResolvedValue({ id: 2, key: 'NEW' });
    globalThis.IOUtils.exists = vi.fn(async () => true);
    globalThis.IOUtils.move = vi.fn(async () => {});
    globalThis.IOUtils.copy = vi.fn(async () => {});
    globalThis.IOUtils.remove = vi.fn(async () => {});
    // ZW311-DS-02: the restore is a folder move → nsIFile.renameTo.
    files = useRenameComponents();
  });

  it('rejects invalid entry', async () => {
    const r = await restoreTrashedFolder(null, { watchRoot: '/watch' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('invalid-entry');
  });

  it('rejects when watchRoot is unset', async () => {
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no-watch-root');
  });

  it('returns trash-source-missing when the src does not exist', async () => {
    globalThis.IOUtils.exists = vi.fn(async () => false);
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('trash-source-missing');
  });

  it('happy path: renames src → watchRoot/originalName (no IOUtils.move) + recreates collection', async () => {
    // Source exists; destination doesn't (no collision).
    globalThis.IOUtils.exists = vi.fn(async (p) =>
      p === '/watch/.zotero-watch-trash/Methods'
    );
    const r = await restoreTrashedFolder({ name: 'Methods', originalName: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(true);
    expect(r.restoredTo).toBe('Methods');
    expect(renameCalls(files)).toEqual([
      { from: '/watch/.zotero-watch-trash/Methods', toParent: '/watch', toName: 'Methods' },
    ]);
    expect(globalThis.IOUtils.move).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.copy).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.remove).not.toHaveBeenCalled();
    // The collection chain is recreated under the entry's OWN mapping (legacy here).
    expect(canonicalPath.relativePathToCollection).toHaveBeenCalledWith(
      'Methods', { createIfMissing: true }, expect.objectContaining({ id: 'legacy', sourcePath: '/watch' })
    );
  });

  it('RST.6 collision: target exists → suffix .restored.<ts>', async () => {
    // src + the original target exist; the suffixed target is free.
    globalThis.IOUtils.exists = vi.fn(async (p) =>
      p === '/watch/.zotero-watch-trash/Methods' || p === '/watch/Methods'
    );
    const before = Date.now();
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(true);
    expect(r.restoredTo).toMatch(/^Methods\.restored\.\d+$/);
    const stamp = parseInt(r.restoredTo.match(/Methods\.restored\.(\d+)$/)[1], 10);
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(renameCalls(files)).toEqual([
      { from: '/watch/.zotero-watch-trash/Methods', toParent: '/watch', toName: r.restoredTo },
    ]);
  });

  it('strips timestamp suffix from `name` when originalName is not provided', async () => {
    globalThis.IOUtils.exists = vi.fn(async (p) =>
      p === '/watch/.zotero-watch-trash/Methods.1779671312304'
    );
    const r = await restoreTrashedFolder({ name: 'Methods.1779671312304' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(true);
    expect(r.restoredTo).toBe('Methods');
  });

  it('returns ok with `warning` when collection recreation fails', async () => {
    globalThis.IOUtils.exists = vi.fn(async (p) =>
      p === '/watch/.zotero-watch-trash/Methods'
    );
    canonicalPath.relativePathToCollection.mockRejectedValueOnce(new Error('boom'));
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(true);
    expect(r.warning).toMatch(/collection-recreate-failed/);
  });

  // 3.1.1 fail-closed: no plugin-level copy fallback, and the old rollback — a
  // RECURSIVE remove of dstAbs — could wipe a directory this call never created.
  it('rename failure → io-error; folder stays in plugin trash; no copy, nothing removed', async () => {
    globalThis.IOUtils.exists = vi.fn(async (p) =>
      p === '/watch/.zotero-watch-trash/Methods'
    );
    files = useRenameComponents(() => { throw xpcomNotFound(); });
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('io-error');
    expect(globalThis.IOUtils.move).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.copy).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.remove).not.toHaveBeenCalled();
    expect(canonicalPath.relativePathToCollection).not.toHaveBeenCalled();
  });

  it('original AND suffixed targets occupied → destination-exists; nothing moved or removed', async () => {
    globalThis.IOUtils.exists = vi.fn(async () => true); // every candidate exists
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('destination-exists');
    expect(renameCalls(files)).toHaveLength(0);
    expect(globalThis.IOUtils.move).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.copy).not.toHaveBeenCalled();
    expect(globalThis.IOUtils.remove).not.toHaveBeenCalled();
  });

  it('an exists() error on the target counts as occupied: restores under a suffix, never onto it', async () => {
    globalThis.IOUtils.exists = vi.fn(async (p) => {
      if (p === '/watch/Methods') throw new Error('EIO');
      return p === '/watch/.zotero-watch-trash/Methods';
    });
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(true);
    expect(r.restoredTo).toMatch(/^Methods\.restored\.\d+$/);
    const calls = renameCalls(files);
    expect(calls).toHaveLength(1);
    expect(calls[0].toName).not.toBe('Methods');
  });
});

// ─── UT-MISSING-1 (UX-MISSING-1 backend) ─────────────────────────────────────

describe('UT-MISSING-1: listMissing', () => {
  it('returns only MISSING file records', async () => {
    const store = await makeStore();
    store.add(createFileRecord({ localPath: 'clean.pdf', zoteroAttachmentKey: 'A', state: STATE.CLEAN }));
    store.add(createFileRecord({ localPath: 'm1.pdf', zoteroAttachmentKey: 'M1', state: STATE.MISSING }));
    store.add(createFileRecord({ localPath: 'm2.pdf', zoteroAttachmentKey: 'M2', state: STATE.MISSING }));
    store.add(createFileRecord({ localPath: 'sup.pdf', zoteroAttachmentKey: 'S', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    const list = listMissing(store);
    expect(list.map((r) => r.zoteroAttachmentKey).sort()).toEqual(['M1', 'M2']);
  });

  it('tolerates an uninitialized / shapeless store (returns [])', async () => {
    expect(listMissing({})).toEqual([]);
    const store = new TrackingStore(); // not initialized → getMissingFiles throws
    expect(listMissing(store)).toEqual([]);
  });
});

describe('UT-MISSING-1: stopTrackingMissing is tracking-only', () => {
  it('removes the tracking record and persists it', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'm1.pdf', zoteroAttachmentKey: 'M1', zoteroItemKey: 'PA1',
      lastSyncedHash: 'h1', state: STATE.MISSING,
    });
    store.add(rec);
    const saveSpy = vi.spyOn(store, 'save');

    const result = await stopTrackingMissing('m1.pdf', { store });
    expect(result.ok).toBe(true);
    expect(store.getByLocalPath('m1.pdf')).toBe(null);
    expect(saveSpy).toHaveBeenCalled();
  });

  it('NEVER calls any Zotero item delete/trash/erase API', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'm1.pdf', zoteroAttachmentKey: 'M1', state: STATE.MISSING,
    });
    store.add(rec);

    // Instrument every plausible Zotero deletion entry-point so we can
    // prove the action is tracking-only.
    const deleted = vi.fn();
    const eraseTx = vi.fn(async () => {});
    const itemErase = vi.fn(async () => {});
    Zotero.Items.get = vi.fn(() => ({
      get deleted() { deleted(); return false; },
      set deleted(_v) { deleted(); },
      eraseTx,
      erase: itemErase,
      isInTrash: vi.fn(() => false),
    }));
    Zotero.Items.getByLibraryAndKeyAsync = vi.fn(async () => ({
      eraseTx, erase: itemErase,
      set deleted(_v) { deleted(); },
    }));
    Zotero.Items.trashTx = vi.fn(async () => {});
    Zotero.Items.erase = vi.fn(async () => {});

    const result = await stopTrackingMissing('m1.pdf', { store });
    expect(result.ok).toBe(true);
    // The Zotero item must never be touched.
    expect(deleted).not.toHaveBeenCalled();
    expect(eraseTx).not.toHaveBeenCalled();
    expect(itemErase).not.toHaveBeenCalled();
    expect(Zotero.Items.trashTx).not.toHaveBeenCalled();
    expect(Zotero.Items.erase).not.toHaveBeenCalled();
    expect(Zotero.Items.getByLibraryAndKeyAsync).not.toHaveBeenCalled();
    expect(Zotero.Items.get).not.toHaveBeenCalled();
    // No tombstone either — this is a forget, not a soft-delete.
    expect(store.getAllOfType('tombstone').length).toBe(0);
  });

  it('rolls back (record restored) when save() fails', async () => {
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'm1.pdf', zoteroAttachmentKey: 'M1', state: STATE.MISSING,
    });
    store.add(rec);
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'));

    const result = await stopTrackingMissing('m1.pdf', { store });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('save-failed');
    // Record restored by rollback.
    const restored = store.getByLocalPath('m1.pdf');
    expect(restored).toBeTruthy();
    expect(restored.state).toBe(STATE.MISSING);
    expect(restored.zoteroAttachmentKey).toBe('M1');
  });

  it('rejects a non-MISSING record (not-missing) and a missing path (invalid-record)', async () => {
    const store = await makeStore();
    store.add(createFileRecord({ localPath: 'clean.pdf', state: STATE.CLEAN }));
    expect((await stopTrackingMissing('clean.pdf', { store })).reason).toBe('not-missing');
    expect((await stopTrackingMissing('nope.pdf', { store })).reason).toBe('invalid-record');
    expect((await stopTrackingMissing('', { store })).reason).toBe('invalid-path');
  });
});

// ─── UT-840 (3.1.1, ZW311-DS-01): Discard local edit never self-copies ──────
//
// For a LINKED attachment getFilePathAsync() IS the watch-folder file, so
// "restore from Zotero" was IOUtils.copy(p, p) — which Gecko implements by
// opening the destination with O_TRUNC before reading the source: the only
// copy became 0 bytes and the record was re-stamped CLEAN (verified live on
// Zotero 10.0.9).

describe('UT-840: DISCARD_LOCAL refuses a linked file or a self-copy (ZW311-DS-01)', () => {
  function conflictRecord(extra = {}) {
    return createFileRecord({
      localPath: 'Methods/paper.pdf', zoteroAttachmentKey: 'ATT1',
      lastSyncedHash: 'OLDHASH', state: STATE.CONFLICT_BLOCKED, ...extra,
    });
  }

  it('linked file (isLinkedFileAttachment() === true) → linked-file; no copy, record untouched', async () => {
    const reportSpy = vi.spyOn(warningSink, 'report');
    const store = await makeStore();
    const rec = conflictRecord();
    store.add(rec);
    const getFilePathAsync = vi.fn(async () => '/watch/Methods/paper.pdf');
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', attachmentLinkMode: 2, isLinkedFileAttachment: () => true, getFilePathAsync,
    });

    const r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('linked-file');
    expect(r.error).toMatch(/linked file/i);
    expect(r.error).toMatch(/only copy/i);
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(getFilePathAsync).not.toHaveBeenCalled(); // refused before any file IO
    const kept = store.getByLocalPath('Methods/paper.pdf');
    expect(kept.state).toBe(STATE.CONFLICT_BLOCKED);
    expect(kept.lastSyncedHash).toBe('OLDHASH');
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'conflict-discard-local', reason: 'linked-file',
    }));
    reportSpy.mockRestore();
  });

  it('linked file detected by attachmentLinkMode === LINK_MODE_LINKED_FILE alone → refused', async () => {
    const prevAttachments = Zotero.Attachments;
    Zotero.Attachments = { ...prevAttachments, LINK_MODE_LINKED_FILE: 2 };
    try {
      const store = await makeStore();
      const rec = conflictRecord();
      store.add(rec);
      Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
        key: 'ATT1', attachmentLinkMode: 2, getFilePathAsync: vi.fn(async () => '/watch/Methods/paper.pdf'),
      });
      const r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
      expect(r.reason).toBe('linked-file');
      expect(IOUtils.copy).not.toHaveBeenCalled();
    } finally {
      Zotero.Attachments = prevAttachments;
    }
  });

  it('source path is the destination (case-only alias) → same-file; no copy', async () => {
    const store = await makeStore();
    const rec = conflictRecord();
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', attachmentLinkMode: 0, isLinkedFileAttachment: () => false,
      getFilePathAsync: vi.fn(async () => '/WATCH/methods/PAPER.pdf'),
    });
    const r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('same-file');
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(store.getByLocalPath('Methods/paper.pdf').state).toBe(STATE.CONFLICT_BLOCKED);
  });

  it('source path equals the destination only after PathUtils.normalize → same-file; no copy', async () => {
    const store = await makeStore();
    const rec = conflictRecord();
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', attachmentLinkMode: 0, isLinkedFileAttachment: () => false,
      getFilePathAsync: vi.fn(async () => '/watch/Other/../Methods/./paper.pdf'),
    });
    const r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
    expect(r.reason).toBe('same-file');
    expect(IOUtils.copy).not.toHaveBeenCalled();
  });

  it('PathUtils.normalize throwing (Unix realpath on a missing path) still refuses a lexical alias, but not a distinct path', async () => {
    PathUtils.normalize = vi.fn(() => { throw new Error('NS_ERROR_FILE_NOT_FOUND'); });
    const store = await makeStore();
    const rec = conflictRecord();
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', isLinkedFileAttachment: () => false,
      getFilePathAsync: vi.fn(async () => '/Watch/Methods/paper.pdf/'),
    });
    let r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
    expect(r.reason).toBe('same-file');
    expect(IOUtils.copy).not.toHaveBeenCalled();

    // A genuinely separate stored copy is still restored.
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', isLinkedFileAttachment: () => false,
      getFilePathAsync: vi.fn(async () => '/zotero/storage/ATT1/paper.pdf'),
    });
    r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
    expect(r.ok).toBe(true);
    expect(IOUtils.copy).toHaveBeenCalledWith('/zotero/storage/ATT1/paper.pdf', '/watch/Methods/paper.pdf');
  });

  it('isLinkedFileAttachment() throwing → treated as linked (cannot rule it out) → refused', async () => {
    const store = await makeStore();
    const rec = conflictRecord();
    store.add(rec);
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'ATT1', isLinkedFileAttachment: () => { throw new Error('boom'); },
      getFilePathAsync: vi.fn(async () => '/zotero/storage/ATT1/paper.pdf'),
    });
    const r = await resolveConflict(rec, CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store, syncRoot: SYNC_ROOT_INFO });
    expect(r.reason).toBe('linked-file');
    expect(IOUtils.copy).not.toHaveBeenCalled();
  });

  it('canDiscardLocal: false for a linked file / unresolvable lookup, true for a stored copy', async () => {
    const { canDiscardLocal } = suppressionResolver;
    expect(typeof canDiscardLocal).toBe('function');
    const rec = conflictRecord();

    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({ key: 'ATT1', isLinkedFileAttachment: () => true });
    expect(await canDiscardLocal(rec, { syncRoot: SYNC_ROOT_INFO })).toBe(false);

    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({ key: 'ATT1', isLinkedFileAttachment: () => false, attachmentLinkMode: 0 });
    expect(await canDiscardLocal(rec, { syncRoot: SYNC_ROOT_INFO })).toBe(true);

    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(null);
    expect(await canDiscardLocal(rec, { syncRoot: SYNC_ROOT_INFO })).toBe(false);

    Zotero.Items.getByLibraryAndKeyAsync.mockRejectedValue(new Error('db'));
    expect(await canDiscardLocal(rec, { syncRoot: SYNC_ROOT_INFO })).toBe(false);

    expect(await canDiscardLocal(null)).toBe(false);
    expect(await canDiscardLocal({ type: 'collection', zoteroAttachmentKey: 'X' })).toBe(false);
  });
});

// ─── UT-841 (3.1.1, ZW311-DS-02): folder moves never go through IOUtils.move ─
//
// IOUtils.move on a cross-volume DIRECTORY falls back to CopyDirectoryTo, which
// skips every entry it fails to copy and still returns success, then
// Remove(true)s the source — verified live on Zotero 10.0.9 (truncated/empty
// files at the destination, source gone). nsIFile.renameTo is one atomic
// rename that fails (NS_ERROR_FILE_ACCESS_DENIED) across volumes and never copies.

describe('UT-841: folder moves are one atomic renameTo; cross-volume keeps the folder (ZW311-DS-02)', () => {
  async function storeWithTopic() {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'Topic', zoteroCollectionKey: 'CK', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    store.add(createFileRecord({
      localPath: 'Topic/a.pdf', zoteroAttachmentKey: 'A1', state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    }));
    return store;
  }

  it('MOVE_OUTSIDE folder across volumes → cross-volume; folder + records kept; no IOUtils move/copy/remove', async () => {
    const reportSpy = vi.spyOn(warningSink, 'report');
    const files = useRenameComponents(() => { throw xpcomAccessDenied(); });
    const store = await storeWithTopic();
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const rec = store.getCollectionRecord('CK');

    const r = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/Volumes/USB',
    });

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('cross-volume');
    expect(r.error).toMatch(/different drive/i);
    expect(r.error).toMatch(/left where it is/i);
    expect(r.error).toMatch(/by hand/i);
    expect(renameCalls(files)).toEqual([{ from: '/watch/Topic', toParent: '/Volumes/USB', toName: 'Topic' }]);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
    expect(store.getByLocalPath('Topic/a.pdf')).toBeTruthy();
    expect(reportSpy).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'suppression-move-outside-collection', reason: 'cross-volume',
    }));
    reportSpy.mockRestore();
  });

  it('a refusal recognised only by its message (no .result/.name) still maps to cross-volume', async () => {
    useRenameComponents(() => { throw new Error('rename failed: EXDEV cross-device link'); });
    const store = await storeWithTopic();
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const r = await resolveCollection(store.getCollectionRecord('CK'), COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/Volumes/USB',
    });
    expect(r.reason).toBe('cross-volume');
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('no nsIFile.renameTo available → io-error, never a fallback to IOUtils.move (fail-closed)', async () => {
    useGecko140Components(); // nsIFile without renameTo
    const store = await storeWithTopic();
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const r = await resolveCollection(store.getCollectionRecord('CK'), COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/elsewhere',
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('io-error');
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('CK')).toBeTruthy();

    globalThis.Components = undefined; // no XPCOM at all
    const r2 = await resolveCollection(store.getCollectionRecord('CK'), COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/elsewhere',
    });
    expect(r2.reason).toBe('io-error');
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('restoreTrashedFolder across volumes → cross-volume; folder stays in plugin trash; no collection recreated', async () => {
    const files = useRenameComponents(() => { throw xpcomAccessDenied(); });
    IOUtils.exists.mockImplementation(async (p) => p === '/watch/.zotero-watch-trash/Methods');
    const r = await restoreTrashedFolder({ name: 'Methods' }, { watchRoot: '/watch' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('cross-volume');
    expect(r.error).toMatch(/different drive/i);
    expect(renameCalls(files)).toHaveLength(1);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
    expect(canonicalPathMod.relativePathToCollection).not.toHaveBeenCalled();
  });

  it('single-FILE MOVE_OUTSIDE is unchanged: one IOUtils.move with noOverwrite, no renameTo', async () => {
    const files = useRenameComponents();
    const store = await makeStore();
    const rec = createFileRecord({
      localPath: 'Topic/p.pdf', zoteroAttachmentKey: 'A', lastSyncedHash: 'h1',
      state: STATE.OUT_OF_SCOPE_SUPPRESSED,
    });
    store.add(rec);
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const r = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/elsewhere' });
    expect(r.ok).toBe(true);
    expect(IOUtils.move).toHaveBeenCalledTimes(1);
    expect(IOUtils.move).toHaveBeenCalledWith('/watch/Topic/p.pdf', '/elsewhere/p.pdf', { noOverwrite: true });
    expect(renameCalls(files)).toHaveLength(0);
  });
});

// ─── UT-842 (3.1.1, ZW311-DS-04): resolve against the record's OWN watch folder
//
// Upgraded install: the folded mapping 'legacy' watches /A (the sourcePath
// scalar is still /A), an added mapping m2 watches /B; both hold "Methods".
// Resolving m2's suppressed "Methods" used to act on /A/Methods (the legacy
// folder's LIVE folder) and drop the legacy records (store calls defaulted to
// the 'legacy' key).

describe('UT-842: per-record watch-folder resolution (ZW311-DS-04)', () => {
  function useMappings({ withLegacy = true, scalar = '/A' } = {}) {
    const list = [];
    if (withLegacy) list.push({ id: 'legacy', sourcePath: '/A', scopeMode: 'library', syncRootLibraryID: 1 });
    list.push({ id: 'm2', sourcePath: '/B', scopeMode: 'collection', syncRootCollectionKey: 'M2ROOT', syncRootLibraryID: 1 });
    usePrefs({ sourcePath: scalar, watchMappingsMulti: true, watchMappings: JSON.stringify(list) });
  }

  async function seedTwoMethods() {
    const store = await makeStore();
    store.add(createCollectionRecord({ mappingId: 'legacy', localPath: 'Methods', zoteroCollectionKey: 'KLEG', state: STATE.CLEAN }));
    store.add(createCollectionRecord({ mappingId: 'm2', localPath: 'Methods', zoteroCollectionKey: 'KM2', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    store.add(createFileRecord({ mappingId: 'legacy', localPath: 'Methods/live-legacy.pdf', zoteroAttachmentKey: 'ALEG', lastSyncedHash: 'hL', state: STATE.CLEAN }));
    store.add(createFileRecord({ mappingId: 'legacy', localPath: 'Methods/same.pdf', zoteroAttachmentKey: 'ALS', lastSyncedHash: 'hLS', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    store.add(createFileRecord({ mappingId: 'm2', localPath: 'Methods/suppressed-m2.pdf', zoteroAttachmentKey: 'AM2', lastSyncedHash: 'hM', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    store.add(createFileRecord({ mappingId: 'm2', localPath: 'Methods/same.pdf', zoteroAttachmentKey: 'AMS', lastSyncedHash: 'hMS', state: STATE.OUT_OF_SCOPE_SUPPRESSED }));
    return store;
  }

  function expectLegacyUntouched(store) {
    expect(store.getCollectionRecord('KLEG')).toBeTruthy();
    expect(store.getCollectionRecord('KLEG').state).toBe(STATE.CLEAN);
    expect(store.getByLocalPath('Methods/live-legacy.pdf', 'legacy').state).toBe(STATE.CLEAN);
    const same = store.getByLocalPath('Methods/same.pdf', 'legacy');
    expect(same.state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
    expect(same.lastSyncedHash).toBe('hLS');
  }

  it('folder MOVE_OUTSIDE on m2 renames /B/Methods only; only m2 records are dropped', async () => {
    useMappings();
    const files = useRenameComponents();
    const store = await seedTwoMethods();
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/A/') || p.startsWith('/B/'));

    const r = await resolveCollection(store.getCollectionRecord('KM2'), COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, {
      store, targetDir: '/outside',
    });

    expect(r.ok).toBe(true);
    expect(renameCalls(files)).toEqual([{ from: '/B/Methods', toParent: '/outside', toName: 'Methods' }]);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('KM2')).toBe(null);
    expect(store.getByLocalPath('Methods/suppressed-m2.pdf', 'm2')).toBe(null);
    expect(store.getByLocalPath('Methods/same.pdf', 'm2')).toBe(null);
    expectLegacyUntouched(store);
  });

  it('file MOVE_OUTSIDE on m2 moves /B/… and tombstones/removes only the m2 record', async () => {
    useMappings();
    const store = await seedTwoMethods();
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/A/') || p.startsWith('/B/'));
    const rec = store.getByLocalPath('Methods/same.pdf', 'm2');

    const r = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/outside' });

    expect(r.ok).toBe(true);
    expect(IOUtils.move).toHaveBeenCalledWith('/B/Methods/same.pdf', '/outside/same.pdf', { noOverwrite: true });
    expect(store.getByLocalPath('Methods/same.pdf', 'm2')).toBe(null);
    const tombstones = store.getAllOfType('tombstone');
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0].mappingId).toBe('m2');
    expectLegacyUntouched(store);
  });

  it('KEEP_LOCAL / RESTAMP on an m2 record mutate only the m2 record (same localPath as a legacy one)', async () => {
    useMappings();
    const store = await seedTwoMethods();
    const rec = store.getByLocalPath('Methods/same.pdf', 'm2');

    expect((await resolve(rec, RESOLUTION_ACTION.KEEP_LOCAL, { store })).ok).toBe(true);
    expect(store.getByLocalPath('Methods/same.pdf', 'm2').state).toBe(STATE.USER_DETACHED);
    expectLegacyUntouched(store);

    store.update('Methods/same.pdf', { state: STATE.CONFLICT_BLOCKED }, 'm2');
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/B/'));
    const r = await resolveConflict(store.getByLocalPath('Methods/same.pdf', 'm2'), CONFLICT_RESOLUTION_ACTION.RESTAMP_BASELINE, { store });
    expect(r.ok).toBe(true);
    expect(IOUtils.exists).toHaveBeenCalledWith('/B/Methods/same.pdf');
    expect(IOUtils.exists).not.toHaveBeenCalledWith('/A/Methods/same.pdf');
    const m2 = store.getByLocalPath('Methods/same.pdf', 'm2');
    expect(m2.state).toBe(STATE.CLEAN);
    expect(m2.lastSyncedHash).not.toBe('hMS');
    expectLegacyUntouched(store);
  });

  it('REINSTATE / DISCARD on an m2 record resolve the sync root of m2, not the legacy scalars', async () => {
    useMappings();
    const store = await seedTwoMethods();
    canonicalPathMod.resolveSyncRoot.mockResolvedValue({ collection: { id: 200, key: 'M2ROOT' }, libraryID: 1 });
    const parent = { id: 9, addToCollection: vi.fn(), save: vi.fn(async () => {}) };
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({ key: 'AMS', parentItemID: 9 });
    Zotero.Items.get.mockReturnValue(parent);

    const r = await resolve(store.getByLocalPath('Methods/same.pdf', 'm2'), RESOLUTION_ACTION.REINSTATE, { store });

    expect(r.ok).toBe(true);
    expect(canonicalPathMod.resolveSyncRoot).toHaveBeenCalledWith(expect.objectContaining({ id: 'm2', sourcePath: '/B' }));
    expect(parent.addToCollection).toHaveBeenCalledWith(200);
    expect(store.getByLocalPath('Methods/same.pdf', 'm2').state).toBe(STATE.CLEAN);
    expectLegacyUntouched(store);

    // DISCARD: the copy lands in /B, never /A.
    store.update('Methods/same.pdf', { state: STATE.CONFLICT_BLOCKED }, 'm2');
    canonicalPathMod.resolveSyncRoot.mockClear();
    Zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
      key: 'AMS', isLinkedFileAttachment: () => false, getFilePathAsync: vi.fn(async () => '/zotero/storage/AMS/same.pdf'),
    });
    const d = await resolveConflict(store.getByLocalPath('Methods/same.pdf', 'm2'), CONFLICT_RESOLUTION_ACTION.DISCARD_LOCAL, { store });
    expect(d.ok).toBe(true);
    expect(canonicalPathMod.resolveSyncRoot).toHaveBeenCalledWith(expect.objectContaining({ id: 'm2' }));
    expect(IOUtils.copy).toHaveBeenCalledWith('/zotero/storage/AMS/same.pdf', '/B/Methods/same.pdf');
    expectLegacyUntouched(store);
  });

  it('folder list ON without a "legacy" mapping: a legacy-keyed record is refused (no-watch-root), never resolved against the stale scalar', async () => {
    useMappings({ withLegacy: false, scalar: '/stale' });
    const files = useRenameComponents();
    const store = await makeStore();
    const col = createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'KOLD', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    const file = createFileRecord({ localPath: 'Methods/x.pdf', zoteroAttachmentKey: 'AX', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(col);
    store.add(file);

    const r1 = await resolveCollection(col, COLLECTION_RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/outside' });
    const r2 = await resolve(file, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/outside' });
    const r3 = await resolve(file, RESOLUTION_ACTION.REINSTATE, { store });

    for (const r of [r1, r2, r3]) {
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('no-watch-root');
    }
    expect(IOUtils.exists).not.toHaveBeenCalled();
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(renameCalls(files)).toHaveLength(0);
    expect(canonicalPathMod.resolveSyncRoot).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('KOLD')).toBeTruthy();
    expect(store.getByLocalPath('Methods/x.pdf').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
  });

  it('folder list ON but empty, or gate OFF with a non-legacy record → no-watch-root; nothing touched', async () => {
    usePrefs({ sourcePath: '/stale', watchMappingsMulti: true, watchMappings: '[]' });
    const store = await makeStore();
    const legacyRec = createFileRecord({ localPath: 'x.pdf', zoteroAttachmentKey: 'AX', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(legacyRec);
    expect((await resolve(legacyRec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/o' })).reason).toBe('no-watch-root');

    usePrefs({ sourcePath: '/watch' }); // gate OFF
    const strayRec = createFileRecord({ mappingId: 'm9', localPath: 'x.pdf', zoteroAttachmentKey: 'AY', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(strayRec);
    expect((await resolve(strayRec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/o' })).reason).toBe('no-watch-root');
    expect(IOUtils.exists).not.toHaveBeenCalled();
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('tracking-only actions (KEEP_LOCAL folder, PAUSE_SYNC) still work when the mapping is gone', async () => {
    useMappings({ withLegacy: false, scalar: '/stale' });
    const store = await makeStore();
    const col = createCollectionRecord({ localPath: 'Methods', zoteroCollectionKey: 'KOLD', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    const file = createFileRecord({ localPath: 'p.pdf', zoteroAttachmentKey: 'AP', state: STATE.CONFLICT_BLOCKED });
    store.add(col);
    store.add(file);
    expect((await resolveCollection(col, COLLECTION_RESOLUTION_ACTION.KEEP_LOCAL, { store })).ok).toBe(true);
    expect((await resolveConflict(file, CONFLICT_RESOLUTION_ACTION.PAUSE_SYNC, { store })).ok).toBe(true);
    expect(store.getCollectionRecord('KOLD').state).toBe(STATE.USER_DETACHED);
    expect(store.getByLocalPath('p.pdf').state).toBe(STATE.USER_DETACHED);
  });

  it('gate OFF (single-root): a legacy record still resolves against the sourcePath scalar', async () => {
    const store = await makeStore();
    const rec = createFileRecord({ localPath: 'Methods/p.pdf', zoteroAttachmentKey: 'A', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);
    IOUtils.exists.mockImplementation(async (p) => p.startsWith('/watch/'));
    const r = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/o' });
    expect(r.ok).toBe(true);
    expect(IOUtils.move).toHaveBeenCalledWith('/watch/Methods/p.pdf', '/o/p.pdf', { noOverwrite: true });
  });

  it('listTrashedFolders() lists every active watch folder, tagging each entry with its mapping + root', async () => {
    useMappings();
    IOUtils.exists.mockImplementation(async (p) => p === '/A/.zotero-watch-trash' || p === '/B/.zotero-watch-trash');
    IOUtils.getChildren = vi.fn(async (dir) => [`${dir}/Methods`]);
    IOUtils.stat = vi.fn(async () => ({ type: 'directory' }));

    const entries = await listTrashedFolders();

    const tags = entries.map((e) => `${e.mappingId}|${e.watchRoot}|${e.name}`).sort();
    expect(tags).toEqual(['legacy|/A|Methods', 'm2|/B|Methods']);
  });

  it('listTrashedFolders() with the folder list ON but empty lists nothing (never the stale scalar)', async () => {
    usePrefs({ sourcePath: '/stale', watchMappingsMulti: true, watchMappings: '[]' });
    IOUtils.getChildren = vi.fn(async (dir) => [`${dir}/Methods`]);
    IOUtils.stat = vi.fn(async () => ({ type: 'directory' }));
    expect(await listTrashedFolders()).toEqual([]);
    expect(IOUtils.getChildren).not.toHaveBeenCalled();
  });

  it('restoreTrashedFolder(m2 entry) renames inside /B and recreates the collection under m2', async () => {
    useMappings();
    const files = useRenameComponents();
    canonicalPathMod.relativePathToCollection.mockResolvedValue({ id: 3, key: 'NEWM2' });
    IOUtils.exists.mockImplementation(async (p) => p === '/B/.zotero-watch-trash/Methods' || p === '/A/.zotero-watch-trash/Methods');

    const r = await restoreTrashedFolder({ name: 'Methods', originalName: 'Methods', mappingId: 'm2' });

    expect(r.ok).toBe(true);
    expect(renameCalls(files)).toEqual([{ from: '/B/.zotero-watch-trash/Methods', toParent: '/B', toName: 'Methods' }]);
    expect(canonicalPathMod.relativePathToCollection).toHaveBeenCalledWith(
      'Methods', { createIfMissing: true }, expect.objectContaining({ id: 'm2' })
    );
  });

  it('watchRootForRecord exposes the resolved root (null when unresolvable)', async () => {
    const { watchRootForRecord } = suppressionResolver;
    expect(typeof watchRootForRecord).toBe('function');
    useMappings();
    expect(watchRootForRecord({ mappingId: 'm2' })).toBe('/B');
    expect(watchRootForRecord({ mappingId: 'legacy' })).toBe('/A');
    expect(watchRootForRecord({})).toBe('/A');
    expect(watchRootForRecord({ mappingId: 'gone' })).toBe(null);
    useMappings({ withLegacy: false, scalar: '/stale' });
    expect(watchRootForRecord({ mappingId: 'legacy' })).toBe(null);
  });

  it('stopTrackingMissing forgets only the record of the given mapping', async () => {
    const store = await makeStore();
    store.add(createFileRecord({ mappingId: 'legacy', localPath: 'Methods/x.pdf', zoteroAttachmentKey: 'L', state: STATE.MISSING }));
    store.add(createFileRecord({ mappingId: 'm2', localPath: 'Methods/x.pdf', zoteroAttachmentKey: 'M', state: STATE.MISSING }));

    const r = await stopTrackingMissing('Methods/x.pdf', { store, mappingId: 'm2' });

    expect(r.ok).toBe(true);
    expect(store.getByLocalPath('Methods/x.pdf', 'm2')).toBe(null);
    expect(store.getByLocalPath('Methods/x.pdf', 'legacy')).toBeTruthy();
  });
});

// ─── UT-843 (3.1.1 delta review): SR-KEEP-01 + CP-AMB-01 ───────────────────
describe('UT-843: KEEP_LOCAL needs no watch root; an unresolved parent is never re-created at the top level', () => {
  let savedCollections, savedCollection;
  beforeEach(() => {
    savedCollections = Zotero.Collections;
    savedCollection = globalThis.Zotero.Collection;
  });
  afterEach(() => {
    Zotero.Collections = savedCollections;
    globalThis.Zotero.Collection = savedCollection;
  });
  function useGoneMapping() {
    usePrefs({ sourcePath: '/stale', watchMappingsMulti: true,
      watchMappings: JSON.stringify([{ id: 'm2', sourcePath: '/B', scopeMode: 'library', syncRootLibraryID: 1 }]) });
  }

  it('SR-KEEP-01: KEEP_LOCAL dismisses a suppressed FILE whose mapping is gone (tracking only, no disk IO)', async () => {
    useGoneMapping();
    const store = await makeStore();
    const rec = createFileRecord({ mappingId: 'gone', localPath: 'Methods/p.pdf', zoteroAttachmentKey: 'AP', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);

    const r = await resolve(rec, RESOLUTION_ACTION.KEEP_LOCAL, { store });

    expect(r.ok).toBe(true);
    expect(store.getByLocalPath('Methods/p.pdf', 'gone').state).toBe(STATE.USER_DETACHED);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
  });

  it('SR-KEEP-01: a disk action on that record still refuses with no-watch-root', async () => {
    useGoneMapping();
    const store = await makeStore();
    const rec = createFileRecord({ mappingId: 'gone', localPath: 'Methods/p.pdf', zoteroAttachmentKey: 'AP', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);

    const r = await resolve(rec, RESOLUTION_ACTION.MOVE_OUTSIDE, { store, targetDir: '/o' });

    expect(r).toMatchObject({ ok: false, reason: 'no-watch-root' });
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('CP-AMB-01: REINSTATE of a nested folder whose parent is unresolved refuses — no top-level collection is created', async () => {
    const store = await makeStore();
    const rec = createCollectionRecord({ localPath: 'Projects/Alpha', zoteroCollectionKey: 'KALPHA', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);
    Zotero.Collections = { getByLibraryAndKeyAsync: vi.fn(async () => null) };
    canonicalPathMod.relativePathToCollection.mockResolvedValueOnce(null); // e.g. 'projects' + 'PROJECTS' both exist
    const ctor = vi.fn();
    globalThis.Zotero.Collection = ctor;

    const r = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.REINSTATE, {
      store, syncRoot: { isLibraryRoot: true, libraryID: 1 }, watchRoot: '/watch',
    });

    expect(r).toMatchObject({ ok: false, reason: 'parent-unresolved' });
    expect(ctor).not.toHaveBeenCalled();
    expect(Zotero.DB.executeTransaction).not.toHaveBeenCalled();
    expect(store.getCollectionRecord('KALPHA').state).toBe(STATE.OUT_OF_SCOPE_SUPPRESSED);
  });

  it('CP-AMB-01: REINSTATE still re-links a LIVE collection even when the parent is unresolved (unchanged)', async () => {
    const store = await makeStore();
    const rec = createCollectionRecord({ localPath: 'Projects/Alpha', zoteroCollectionKey: 'KALPHA', state: STATE.OUT_OF_SCOPE_SUPPRESSED });
    store.add(rec);
    Zotero.Collections = { getByLibraryAndKeyAsync: vi.fn(async () => ({ key: 'KALPHA', id: 7 })) };
    canonicalPathMod.relativePathToCollection.mockResolvedValueOnce(null);

    const r = await resolveCollection(rec, COLLECTION_RESOLUTION_ACTION.REINSTATE, {
      store, syncRoot: { isLibraryRoot: true, libraryID: 1 }, watchRoot: '/watch',
    });

    expect(r.ok).toBe(true);
    expect(store.getCollectionRecord('KALPHA').state).toBe(STATE.CLEAN);
  });

  it('CP-AMB-01: restoreTrashedFolder reports collection-unresolved instead of a silent success', async () => {
    useRenameComponents();
    IOUtils.exists = vi.fn(async (p) => p === '/watch/.zotero-watch-trash/Methods');
    canonicalPathMod.relativePathToCollection.mockResolvedValueOnce(null);

    const r = await restoreTrashedFolder({ name: 'Methods', originalName: 'Methods' }, { watchRoot: '/watch' });

    expect(r.ok).toBe(true);
    expect(r.restoredTo).toBe('Methods');
    expect(r.warning).toMatch(/^collection-unresolved/);
  });
});
