/**
 * Integration tests: mirrorExecutor → warningSink wiring (v2.1 Phase D).
 *
 * Verifies that the right warning categories fire on the right action
 * outcomes. The executor and the sink are both real here; tests inspect
 * sink state after exercising the executor.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../content/utils.mjs', async () => {
  const actual = await vi.importActual('../../content/utils.mjs');
  return {
    ...actual,
    getFileHash: vi.fn(async () => 'fakehash'),
    getPref: vi.fn((key) => ({ sourcePath: '/watch' }[key])),
  };
});

import {
  execute,
  init,
  reset,
} from '../../content/mirrorExecutor.mjs';
import {
  getRecent,
  getCountsByCategory,
  WARNING_CATEGORY,
  _resetForTesting,
} from '../../content/warningSink.mjs';
import { TrackingStore, createFileRecord, createCollectionRecord, STATE } from '../../content/trackingStore.mjs';
import { getFileHash } from '../../content/utils.mjs';

async function makeStore() {
  const store = new TrackingStore();
  store.dataFile = '/tmp/x.json';
  store._initialized = true;
  return store;
}

// Folder moves go through nsIFile.renameTo (ZW311-DS-02); local XPCOM stub
// (test/setup/geckoMocks.js's nsIFile has no renameTo). `renameToImpl` lets a
// test make the rename throw.
let renameToImpl = null;
function installNsIFileMock() {
  renameToImpl = null;
  globalThis.Components = {
    classes: {
      '@mozilla.org/file/local;1': {
        createInstance: vi.fn(() => {
          const f = {
            path: null,
            initWithPath: vi.fn((p) => { f.path = p; }),
            exists: vi.fn(() => true),
            renameTo: vi.fn((newParent, newName) => {
              if (renameToImpl) renameToImpl(f.path, `${newParent.path}/${newName}`);
            }),
          };
          return f;
        }),
      },
    },
    interfaces: { nsIFile: {} },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  Zotero.debug = vi.fn();
  Zotero.logError = vi.fn();
  IOUtils.exists = vi.fn(async () => true);
  IOUtils.makeDirectory = vi.fn(async () => {});
  IOUtils.move = vi.fn(async () => {});
  IOUtils.copy = vi.fn(async () => {});
  IOUtils.remove = vi.fn(async () => {});
  IOUtils.writeJSON = vi.fn(async () => {});
  IOUtils.getChildren = vi.fn(async () => []);
  installNsIFileMock();
  reset();
  _resetForTesting();
  getFileHash.mockImplementation(async () => 'fakehash');
});

describe('mirrorExecutor → warningSink integration', () => {
  it('reports CONFLICT_BLOCKED when moveItem refuses on hash drift', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'old/p.pdf',
      canonicalLocalPath: 'old/p.pdf',
      zoteroAttachmentKey: 'K1',
      lastSyncedHash: 'OLD',
      state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    getFileHash.mockResolvedValueOnce('NEW');

    await execute({
      type: 'moveItem',
      payload: {
        attachmentKey: 'K1',
        oldCanonicalPath: 'old/p.pdf',
        newCanonicalPath: 'new/p.pdf',
      },
    });

    const counts = getCountsByCategory();
    expect(counts.get(WARNING_CATEGORY.CONFLICT_BLOCKED)).toBe(1);
    expect(getRecent(1)[0].attachmentKey).toBe('K1');
  });

  it('reports MISSING_FILE when moveItem target vanished', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'old/p.pdf',
      canonicalLocalPath: 'old/p.pdf',
      zoteroAttachmentKey: 'K1',
      lastSyncedHash: 'OLD',
      state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    // Source gone AND nothing at the destination (a file already at the
    // destination is the "already moved" echo — see the next test).
    IOUtils.exists.mockResolvedValue(false);

    await execute({
      type: 'moveItem',
      payload: {
        attachmentKey: 'K1',
        oldCanonicalPath: 'old/p.pdf',
        newCanonicalPath: 'new/p.pdf',
      },
    });

    const counts = getCountsByCategory();
    expect(counts.get(WARNING_CATEGORY.MISSING_FILE)).toBe(1);
  });

  it('reports NOTHING when moveItem finds the file already at its destination (already-moved echo)', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'old/p.pdf', canonicalLocalPath: 'old/p.pdf',
      zoteroAttachmentKey: 'K1', lastSyncedHash: 'OLD', state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    IOUtils.exists.mockImplementation(async (p) => p === '/watch/new/p.pdf');

    const result = await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'K1', oldCanonicalPath: 'old/p.pdf', newCanonicalPath: 'new/p.pdf' },
    });

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expect(getRecent(10)).toEqual([]);
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('reports CONFLICT_BLOCKED when moveItem would land on an existing file', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'old/p.pdf', canonicalLocalPath: 'old/p.pdf',
      zoteroAttachmentKey: 'K1', lastSyncedHash: 'fakehash', state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    // IOUtils.exists → true for both paths (default mock).

    await execute({
      type: 'moveItem',
      payload: { attachmentKey: 'K1', oldCanonicalPath: 'old/p.pdf', newCanonicalPath: 'new/p.pdf' },
    });

    expect(getCountsByCategory().get(WARNING_CATEGORY.CONFLICT_BLOCKED)).toBe(1);
    const w = getRecent(1)[0];
    expect(w.reason).toBe('destination-exists');
    expect(w.attachmentKey).toBe('K1');
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('reports CONFLICT_BLOCKED when moveFolder would land on an existing folder', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });

    await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(getCountsByCategory().get(WARNING_CATEGORY.CONFLICT_BLOCKED)).toBe(1);
    expect(getRecent(1)[0]).toMatchObject({ reason: 'destination-exists', collectionKey: 'SUB1', path: 'A' });
  });

  it('reports NOTHING for the echo of a case-only folder rename made in Finder (on-disk name already "Methods")', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });
    // Case-insensitive disk: both spellings "exist"; the listing shows the real one.
    IOUtils.getChildren = vi.fn(async () => ['/watch/Methods', '/watch/Other']);

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'methods', newRelativePath: 'Methods' },
    });

    expect(result).toEqual({ ok: false, reason: 'already-moved' });
    expect(getRecent(10)).toEqual([]);
    expect(IOUtils.getChildren).toHaveBeenCalledWith('/watch');
    expect(store.getCollectionRecord('SUB1').localPath).toBe('methods'); // the rename sweep re-keys it
  });

  it('reports CONFLICT_BLOCKED (letter case) when the on-disk spelling of a case-only rename cannot be read', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'methods', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });
    IOUtils.getChildren = vi.fn(async () => { throw new Error('NotReadableError'); });

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'methods', newRelativePath: 'Methods' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'destination-exists', caseOnly: true });
    expect(getCountsByCategory().get(WARNING_CATEGORY.CONFLICT_BLOCKED)).toBe(1);
    expect(getRecent(1)[0].message).toMatch(/letter case/);
    expect(IOUtils.move).not.toHaveBeenCalled();
  });

  it('reports MISSING_FILE (not IO_ERROR) when moveFolder finds neither folder on disk', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });
    IOUtils.exists.mockResolvedValue(false);

    await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    const counts = getCountsByCategory();
    expect(counts.get(WARNING_CATEGORY.MISSING_FILE)).toBe(1);
    expect(counts.get(WARNING_CATEGORY.IO_ERROR)).toBeUndefined();
    expect(getRecent(1)[0].reason).toBe('source-missing');
  });

  it('reports IO_ERROR when the move itself fails', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });
    IOUtils.exists.mockImplementation(async (p) => p === '/watch/A');
    renameToImpl = () => {
      throw Object.assign(new Error('Component returned failure code: 0x80004005 (NS_ERROR_FAILURE) [nsIFile.renameTo]'),
        { name: 'NS_ERROR_FAILURE', result: 0x80004005 });
    };

    await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(getCountsByCategory().get(WARNING_CATEGORY.IO_ERROR)).toBe(1);
    expect(getRecent(1)[0].reason).toBe('move-failed');
    expect(getRecent(1)[0].message).toMatch(/^Failed to move "A" → "B": .*NS_ERROR_FAILURE/);
  });

  it('reports IO_ERROR "left in place … cross drives" when a folder move would cross volumes', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({ localPath: 'A', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN }));
    init({ trackingStore: store });
    IOUtils.exists.mockImplementation(async (p) => p === '/watch/A');
    renameToImpl = () => {
      throw Object.assign(new Error('Component returned failure code: 0x80520015 (NS_ERROR_FILE_ACCESS_DENIED) [nsIFile.renameTo]'),
        { name: 'NS_ERROR_FILE_ACCESS_DENIED', result: 0x80520015 });
    };

    const result = await execute({
      type: 'moveFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'A', newRelativePath: 'B' },
    });

    expect(result).toMatchObject({ ok: false, reason: 'cross-volume' });
    expect(getCountsByCategory().get(WARNING_CATEGORY.IO_ERROR)).toBe(1);
    const w = getRecent(1)[0];
    expect(w).toMatchObject({ reason: 'cross-volume', collectionKey: 'SUB1', actionType: 'moveFolder' });
    expect(w.message).toMatch(/left in place/);
    expect(w.message).toMatch(/cross drives/);
    expect(w.message).toMatch(/by hand/);
    expect(IOUtils.move).not.toHaveBeenCalled();
    expect(IOUtils.copy).not.toHaveBeenCalled();
    expect(IOUtils.remove).not.toHaveBeenCalled();
  });

  it('reports IO_ERROR when createFolder mkdir fails', async () => {
    init({ trackingStore: await makeStore() });
    IOUtils.makeDirectory.mockRejectedValueOnce(new Error('EACCES'));
    await execute({
      type: 'createFolder',
      payload: { collectionKey: 'SUB1', relativePath: 'X' },
    });
    expect(getCountsByCategory().get(WARNING_CATEGORY.IO_ERROR)).toBe(1);
  });

  it('reports SUPPRESSED when deleteFolder fires in Mode 2', async () => {
    const store = await makeStore();
    store.add(createCollectionRecord({
      localPath: 'X', zoteroCollectionKey: 'SUB1', state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    await execute({
      type: 'deleteFolder',
      payload: { collectionKey: 'SUB1', oldRelativePath: 'X' },
    });
    expect(getCountsByCategory().get(WARNING_CATEGORY.SUPPRESSED)).toBe(1);
  });

  it('reports SUPPRESSED when removeItemMembership drops the last membership', async () => {
    const store = await makeStore();
    store.add(createFileRecord({
      localPath: 'p.pdf', zoteroAttachmentKey: 'K1',
      collectionMembershipKeys: ['CAN'], canonicalCollectionKey: 'CAN',
      state: STATE.CLEAN,
    }));
    init({ trackingStore: store });
    await execute({
      type: 'removeItemMembership',
      payload: { attachmentKey: 'K1', collectionKey: 'CAN' },
    });
    expect(getCountsByCategory().get(WARNING_CATEGORY.SUPPRESSED)).toBe(1);
  });

  it('reports UNKNOWN_TARGET when addItemMembership lands on an untracked attachment', async () => {
    init({ trackingStore: await makeStore() });
    await execute({
      type: 'addItemMembership',
      payload: { attachmentKey: 'NOPE', collectionKey: 'C1' },
    });
    expect(getCountsByCategory().get(WARNING_CATEGORY.UNKNOWN_TARGET)).toBe(1);
  });
});
