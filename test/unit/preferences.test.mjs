/**
 * Unit tests for content/preferences.js — UX-1 Mode-3 deletion-disposition
 * picker (changeDiskDeleteOnTrash + refreshDeletionUI).
 *
 * preferences.js is NOT an ES module — it is a verbatim-copied IIFE loaded
 * into a Cu.Sandbox(window). It has no imports we can mock; instead we eval
 * the file's source inside a function scope with `window`, `document`,
 * `Zotero`, `Services`, `ChromeUtils`, etc. provided, and drive its public
 * surface via the `window.WatchFolderPrefs` object it exports.
 *
 * Covers:
 *   UT-220: changeDiskDeleteOnTrash('permanent') → setPref NOT called
 *   UT-221: changeDiskDeleteOnTrash(allowed) → persisted once
 *   UT-222: refreshDeletionUI hides the group outside Mode 3
 *   UT-223: permanent armed in Mode 3 → warn row visible, no card carries wf-sel
 *   UT-224: retired 'os_trash' → rejected by changeDiskDeleteOnTrash
 *   UT-225: stale 'os_trash' in Mode 3 → notice row visible, no card selected, switch works
 *   UT-226: resolver "Move … to trash" actions hidden without an OS-trash API
 *   UT-227: off-grid diskDeleteOnTrash clears Gecko's default radio selection (PREFS-UI-01)
 *   UT-228: "Discard local edit" never offered for a linked file (ZW311-DS-01)
 *   UT-229: resolver refusals explained in plain words; dialogs name the watch
 *           folder; missing-file forget is per mapping (ZW311-DS-02 / DS-04)
 *   UT-230: the retired os_trash notice no longer promises a prompt (PREFS-UI-02)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PREFS_JS = path.resolve(__dirname, '../../content/preferences.js');
const SOURCE = fs.readFileSync(PREFS_JS, 'utf8');

// ── Minimal fake DOM ───────────────────────────────────────────────────────
// getElementById returns a fake element for ANY id (so init()'s other refresh
// helpers don't crash). Elements expose the surface the UX-1 code touches:
// classList.toggle / .hidden / .value / addEventListener. We retain them in a
// registry so tests can assert on specific ids.
function makeFakeElement(id) {
  const classes = new Set();
  return {
    id,
    hidden: false,
    value: undefined,
    classList: {
      _set: classes,
      toggle(name, on) {
        if (on === undefined) on = !classes.has(name);
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains: (name) => classes.has(name),
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    appendChild: vi.fn(),
    setAttribute: vi.fn(),
  };
}

function makeFakeDocument() {
  const registry = new Map();
  return {
    _registry: registry,
    get(id) {
      if (!registry.has(id)) registry.set(id, makeFakeElement(id));
      return registry.get(id);
    },
    getElementById(id) {
      if (!registry.has(id)) registry.set(id, makeFakeElement(id));
      return registry.get(id);
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createElement: () => makeFakeElement('created'),
    createXULElement: () => makeFakeElement('created-xul'),
    l10n: { translateFragment: vi.fn(async () => {}) },
  };
}

/**
 * Load preferences.js into a fresh scope. Returns { prefs, document, store }
 * where `store` is the in-memory pref backing for getPref/setPref.
 * `FilePicker` (optional) replaces the module the IIFE imports at load time.
 */
function loadPrefs(initialPrefs = {}, { FilePicker } = {}) {
  const store = { ...initialPrefs };

  Zotero.Prefs.get = vi.fn((key) => {
    const short = key.replace('extensions.zotero.watchFolder.', '');
    return store[short];
  });
  Zotero.Prefs.set = vi.fn((key, value) => {
    const short = key.replace('extensions.zotero.watchFolder.', '');
    store[short] = value;
  });

  // `const { FilePicker } = ChromeUtils.importESModule(...)` must not throw.
  ChromeUtils.importESModule = vi.fn(() => ({ FilePicker: FilePicker || function () {} }));

  // changeMode() uses Services.prompt.confirm (not in geckoMocks by default).
  Services.prompt.confirm = vi.fn(() => true);

  const fakeWindow = {};
  const document = makeFakeDocument();

  // Run the IIFE in a controlled scope: shadow the free globals it reads.
  // eslint-disable-next-line no-new-func
  const run = new Function(
    'window', 'document', 'Zotero', 'Services', 'ChromeUtils',
    'MozXULElement', 'globalThis',
    SOURCE
  );
  run(fakeWindow, document, Zotero, Services, ChromeUtils, undefined, globalThis);

  return { prefs: fakeWindow.WatchFolderPrefs, document, store };
}

describe('UX-1 preferences: deletion-disposition picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('UT-220: changeDiskDeleteOnTrash("permanent") is rejected — setPref NOT called', () => {
    const { prefs, store } = loadPrefs({ diskDeleteOnTrash: 'plugin_trash', mode: 'mode3' });
    Zotero.Prefs.set.mockClear();

    prefs.changeDiskDeleteOnTrash('permanent');

    expect(Zotero.Prefs.set).not.toHaveBeenCalled();
    expect(store.diskDeleteOnTrash).toBe('plugin_trash'); // unchanged
  });

  it('UT-221: an allowed value persists exactly once', () => {
    const { prefs, store } = loadPrefs({ diskDeleteOnTrash: 'plugin_trash', mode: 'mode3' });
    Zotero.Prefs.set.mockClear();

    prefs.changeDiskDeleteOnTrash('never');

    expect(Zotero.Prefs.set).toHaveBeenCalledTimes(1);
    expect(Zotero.Prefs.set).toHaveBeenCalledWith(
      'extensions.zotero.watchFolder.diskDeleteOnTrash', 'never', true
    );
    expect(store.diskDeleteOnTrash).toBe('never');
  });

  it('UT-222: refreshDeletionUI hides the group outside Mode 3', () => {
    // Mode 1 → group hidden. (init() runs refreshDeletionUI via onLoad.)
    const { prefs, document } = loadPrefs({ diskDeleteOnTrash: 'plugin_trash', mode: 'mode1' });
    prefs.onLoad();
    expect(document.get('watch-folder-deletion-group').hidden).toBe(true);

    // Switching into Mode 3 reveals it; switching back hides it again.
    Services.prompt.confirm = vi.fn(() => true);
    prefs.changeMode('mode3');
    expect(document.get('watch-folder-deletion-group').hidden).toBe(false);

    prefs.changeMode('mode1');
    expect(document.get('watch-folder-deletion-group').hidden).toBe(true);
  });

  it('UT-223: permanent armed in Mode 3 → warn row visible, no card carries wf-sel', () => {
    const { prefs, document } = loadPrefs({ diskDeleteOnTrash: 'permanent', mode: 'mode3' });
    prefs.onLoad();

    const group = document.get('watch-folder-deletion-group');
    const warn = document.get('watch-folder-deletion-permanent-warn');
    expect(group.hidden).toBe(false);          // Mode 3 → group shown
    expect(warn.hidden).toBe(false);            // permanent → warn/revert row revealed

    // None of the three offered cards is marked as the current selection,
    // because 'permanent' is not one of them.
    for (const v of ['ask', 'plugin_trash', 'never']) {
      const card = document.get('wf-deletion-opt-' + v);
      expect(card.classList.contains('wf-sel')).toBe(false);
    }

    // Reverting to plugin_trash hides the warn row and marks that card.
    prefs.changeDiskDeleteOnTrash('plugin_trash');
    expect(document.get('watch-folder-deletion-permanent-warn').hidden).toBe(true);
    expect(document.get('wf-deletion-opt-plugin_trash').classList.contains('wf-sel')).toBe(true);
  });

  // 3.1.1: 'os_trash' is retired — no supported Zotero has an OS-trash API and
  // the old runtime silently fell back to a permanent delete.
  it('UT-224: changeDiskDeleteOnTrash("os_trash") is rejected — setPref NOT called', () => {
    const { prefs, store } = loadPrefs({ diskDeleteOnTrash: 'plugin_trash', mode: 'mode3' });
    Zotero.Prefs.set.mockClear();

    prefs.changeDiskDeleteOnTrash('os_trash');

    expect(Zotero.Prefs.set).not.toHaveBeenCalled();
    expect(store.diskDeleteOnTrash).toBe('plugin_trash');
  });

  it('UT-225: stale os_trash in Mode 3 → notice row shown, no card selected; switching clears it', () => {
    const { prefs, document, store } = loadPrefs({ diskDeleteOnTrash: 'os_trash', mode: 'mode3' });
    prefs.onLoad();

    expect(document.get('watch-folder-deletion-group').hidden).toBe(false);
    expect(document.get('watch-folder-deletion-os-trash-warn').hidden).toBe(false);
    expect(document.get('watch-folder-deletion-permanent-warn').hidden).toBe(true);
    for (const v of ['ask', 'plugin_trash', 'never']) {
      expect(document.get('wf-deletion-opt-' + v).classList.contains('wf-sel')).toBe(false);
    }
    // Rendering alone never rewrites the pref.
    expect(store.diskDeleteOnTrash).toBe('os_trash');

    // Picking a real option (here: the 'ask' card the runtime already behaves
    // as) persists it and hides the notice.
    prefs.changeDiskDeleteOnTrash('ask');
    expect(store.diskDeleteOnTrash).toBe('ask');
    expect(document.get('watch-folder-deletion-os-trash-warn').hidden).toBe(true);
    expect(document.get('wf-deletion-opt-ask').classList.contains('wf-sel')).toBe(true);
  });
});

// ─── UT-226: resolver "Move … to trash" actions need an OS-trash API ─────────
describe('UT-226: suppressed-item resolvers hide the OS-trash action when unavailable', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { Zotero.WatchFolder = undefined; });

  function withResolver(extra) {
    Zotero.WatchFolder = {
      suppressionResolver: {
        RESOLUTION_ACTION: { REINSTATE: 'reinstate', KEEP_LOCAL: 'keep-local', TRASH: 'trash', MOVE_OUTSIDE: 'move-outside' },
        COLLECTION_RESOLUTION_ACTION: {
          REINSTATE: 'reinstate-collection', KEEP_LOCAL: 'keep-local-collection',
          TRASH: 'trash-collection', MOVE_OUTSIDE: 'move-outside-collection',
        },
        listSuppressed: () => [{ type: 'file', localPath: 'a.pdf' }],
        listSuppressedCollections: () => [{ type: 'collection', localPath: 'Topic' }],
        resolve: vi.fn(async () => ({ ok: true })),
        resolveCollection: vi.fn(async () => ({ ok: true })),
        ...extra,
      },
    };
  }

  // Capture the option labels, then cancel the flow.
  function captureSelectLabels() {
    const seen = [];
    Services.prompt.select = vi.fn((win, title, text, labels) => { seen.push(labels); return false; });
    Services.prompt.alert = vi.fn();
    return seen;
  }

  it('file + folder flows omit the trash action when isOSTrashAvailable() is false (Zotero 7–10)', async () => {
    withResolver({ isOSTrashAvailable: () => false });
    const seen = captureSelectLabels();
    const { prefs } = loadPrefs({});

    await prefs.resolveSuppressed();
    await prefs.resolveSuppressedFolders();

    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toContain('Move local file to trash');
    expect(seen[0]).toContain('Move local file outside watch folder');
    expect(seen[1]).not.toContain('Move local folder to trash');
    expect(seen[1]).toContain('Move local folder outside watch folder');
  });

  it('omits it when the helper is missing (fail-safe), offers it when a platform has an OS trash', async () => {
    withResolver({});
    let seen = captureSelectLabels();
    let { prefs } = loadPrefs({});
    await prefs.resolveSuppressed();
    expect(seen[0]).not.toContain('Move local file to trash');

    withResolver({ isOSTrashAvailable: () => true });
    seen = captureSelectLabels();
    ({ prefs } = loadPrefs({}));
    await prefs.resolveSuppressed();
    await prefs.resolveSuppressedFolders();
    expect(seen[0]).toContain('Move local file to trash');
    expect(seen[1]).toContain('Move local folder to trash');
  });
});

// ─── Storage report / Empty trash / Missing files ───────────────────────────

describe('Storage report + Empty Zotero trash + Missing files', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // confirmEx + button-flag constants used by emptyZoteroTrash.
    Services.prompt.confirmEx = vi.fn(() => 0); // default: confirm
    Services.prompt.alert = vi.fn();
    Services.prompt.BUTTON_POS_0 = 1;
    Services.prompt.BUTTON_POS_1 = 1 << 8;
    Services.prompt.BUTTON_TITLE_IS_STRING = 1;
    Services.prompt.BUTTON_TITLE_CANCEL = 2;
  });

  function withApi(extra = {}) {
    Zotero.WatchFolder = {
      storageStrategy: {
        accountingReport: vi.fn(async () => ({
          ok: true, zoteroItemCount: 3, storedCount: 2, linkedCount: 1,
          storedBytes: 2048, watchFolderFileCount: 4, watchFolderBytes: 4096,
          trashedAttachmentCount: 2, trashedBytes: 8192,
        })),
        emptyZoteroTrash: vi.fn(async () => ({ ok: true })),
      },
      suppressionResolver: {},
      ...extra,
    };
  }

  it('exposes the new handlers on WatchFolderPrefs', () => {
    const { prefs } = loadPrefs({});
    expect(typeof prefs.showStorageReport).toBe('function');
    expect(typeof prefs.emptyZoteroTrash).toBe('function');
    expect(typeof prefs.stopTrackingMissing).toBe('function');
  });

  it('showStorageReport calls accountingReport and reveals the output', async () => {
    withApi();
    const { prefs, document } = loadPrefs({});
    await prefs.showStorageReport();
    expect(Zotero.WatchFolder.storageStrategy.accountingReport).toHaveBeenCalled();
    const out = document.get('watch-folder-storage-report-output');
    expect(out.hidden).toBe(false);
    expect(String(out.value)).toMatch(/Stored in Zotero/);
  });

  it('emptyZoteroTrash requires confirm BEFORE calling the API', async () => {
    withApi();
    Services.prompt.confirmEx = vi.fn(() => 1); // user cancels
    const { prefs } = loadPrefs({});
    await prefs.emptyZoteroTrash();
    expect(Services.prompt.confirmEx).toHaveBeenCalled();
    expect(Zotero.WatchFolder.storageStrategy.emptyZoteroTrash).not.toHaveBeenCalled();
  });

  it('emptyZoteroTrash calls the API when confirmed', async () => {
    withApi();
    Services.prompt.confirmEx = vi.fn(() => 0); // user confirms
    const { prefs } = loadPrefs({});
    await prefs.emptyZoteroTrash();
    expect(Zotero.WatchFolder.storageStrategy.emptyZoteroTrash).toHaveBeenCalled();
  });

  it('stopTrackingMissing passes the STRING localPath to the resolver (not the record object)', async () => {
    const stop = vi.fn(async () => ({ ok: true }));
    withApi({ suppressionResolver: { stopTrackingMissing: stop, listMissing: () => [] } });
    const { prefs } = loadPrefs({});
    // the resolver requires a string; passing a record object would be rejected as invalid-path
    await prefs.stopTrackingMissing({ localPath: 'x.pdf' });
    expect(stop).toHaveBeenCalledWith('x.pdf');
  });

  it('stopTrackingMissing also accepts a bare string path', async () => {
    const stop = vi.fn(async () => ({ ok: true }));
    withApi({ suppressionResolver: { stopTrackingMissing: stop, listMissing: () => [] } });
    const { prefs } = loadPrefs({});
    await prefs.stopTrackingMissing('y.pdf');
    expect(stop).toHaveBeenCalledWith('y.pdf');
  });

  it('stopTrackingMissing alerts (no throw) when the API is absent', async () => {
    withApi({ suppressionResolver: {} }); // no stopTrackingMissing
    const { prefs } = loadPrefs({});
    await expect(prefs.stopTrackingMissing({ localPath: 'x.pdf' })).resolves.toBeUndefined();
    expect(Services.prompt.alert).toHaveBeenCalled();
  });
});

// ─── Paused status when a target collection is trashed/missing (v2.9.2) ──────
describe('status header: paused when a mapping target is blocked', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function configuredSingleRoot() {
    return { enabled: true, setupCompleted: true, sourcePath: '/w', scopeMode: 'collection', syncRootCollectionKey: 'K1', mode: 'mode1' };
  }

  it('shows "Paused" when getMappingHealth reports a trashed target', () => {
    Zotero.WatchFolder = {
      getMappingHealth: () => [{ id: 'A', sourcePath: '/w', targetLabel: 'test1', ok: false, reason: 'trashed' }],
    };
    const { prefs, document } = loadPrefs(configuredSingleRoot());
    prefs.onLoad();
    const pill = document.get('watch-folder-status-pill');
    expect(pill.textContent).toBe('Paused');
    expect(pill.className).toContain('is-paused');
    expect(document.get('watch-folder-status-summary').textContent.toLowerCase()).toContain('paused');
  });

  it('shows "Watching" when all mapping targets are healthy', () => {
    Zotero.WatchFolder = {
      getMappingHealth: () => [{ id: 'A', sourcePath: '/w', targetLabel: 'test1', ok: true, reason: null }],
    };
    const { prefs, document } = loadPrefs(configuredSingleRoot());
    prefs.onLoad();
    expect(document.get('watch-folder-status-pill').textContent).toBe('Watching');
  });

  it('does not throw when the bundle API is absent (best-effort)', () => {
    Zotero.WatchFolder = undefined;
    const { prefs, document } = loadPrefs(configuredSingleRoot());
    expect(() => prefs.onLoad()).not.toThrow();
    expect(document.get('watch-folder-status-pill').textContent).toBe('Watching');
  });
});

// ─── UT-227 (PREFS-UI-01): off-grid values clear the radiogroup selection ────
describe('UT-227: off-grid diskDeleteOnTrash clears the radiogroup selection (PREFS-UI-01)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  // Emulates Gecko 140's MozRadiogroup: connectedCallback selects index 0 when
  // the group has no value; `set value` only selects a MATCHING radio (it never
  // clears); `selectedItem = null` clears the selection.
  function makeRadiogroup(values) {
    let idx = 0;
    const el = makeFakeElement('watch-folder-deletion-radio');
    Object.defineProperties(el, {
      value: {
        configurable: true,
        get: () => (idx >= 0 ? values[idx] : ''),
        set: (v) => { const i = values.indexOf(v); if (i >= 0) idx = i; },
      },
      selectedIndex: { configurable: true, get: () => idx, set: (i) => { idx = i; } },
      selectedItem: {
        configurable: true,
        get: () => (idx >= 0 ? { value: values[idx] } : null),
        set: (item) => { idx = item ? values.indexOf(item.value) : -1; },
      },
    });
    return el;
  }

  function loadWithRadio(initialPrefs) {
    const env = loadPrefs(initialPrefs);
    env.document._registry.set('watch-folder-deletion-radio', makeRadiogroup(['ask', 'plugin_trash', 'never']));
    env.prefs.onLoad();
    return env;
  }

  for (const offGrid of ['os_trash', 'permanent', 'bogus']) {
    it(`"${offGrid}" in Mode 3 → no radio left selected (not Gecko's default "Ask me each time")`, () => {
      const { document } = loadWithRadio({ diskDeleteOnTrash: offGrid, mode: 'mode3' });
      const radio = document.get('watch-folder-deletion-radio');
      expect(radio.selectedIndex).toBe(-1);
      expect(radio.selectedItem).toBe(null);
    });
  }

  it('a valid value still selects its radio, and a later pick selects normally', () => {
    const { prefs, document } = loadWithRadio({ diskDeleteOnTrash: 'plugin_trash', mode: 'mode3' });
    expect(document.get('watch-folder-deletion-radio').value).toBe('plugin_trash');
    prefs.changeDiskDeleteOnTrash('never');
    expect(document.get('watch-folder-deletion-radio').value).toBe('never');
  });
});

// ─── UT-228 (ZW311-DS-01): no "Discard local edit" for a linked file ─────────
describe('UT-228: conflict resolver never offers "Discard local edit" for a linked file (ZW311-DS-01)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { Zotero.WatchFolder = undefined; });

  const DISCARD = 'Discard local edit (restore from Zotero)';
  const RECORD = { type: 'file', localPath: 'Methods/paper.pdf', mappingId: 'm2', zoteroAttachmentKey: 'A' };

  function withConflictResolver(extra) {
    Zotero.WatchFolder = {
      suppressionResolver: {
        CONFLICT_RESOLUTION_ACTION: { RESTAMP_BASELINE: 'restamp-baseline', DISCARD_LOCAL: 'discard-local', PAUSE_SYNC: 'pause-sync' },
        listConflicted: () => [RECORD],
        listSuppressed: () => [],
        resolveConflict: vi.fn(async () => ({ ok: true })),
        ...extra,
      },
    };
  }

  function captureSelect() {
    const seen = [];
    Services.prompt.select = vi.fn((win, title, text, labels) => { seen.push({ text, labels }); return false; });
    Services.prompt.alert = vi.fn();
    return seen;
  }

  it('canDiscardLocal() false → Discard is not offered and the prompt says why', async () => {
    const canDiscardLocal = vi.fn(async () => false);
    withConflictResolver({ canDiscardLocal });
    const seen = captureSelect();
    const { prefs } = loadPrefs({});

    await prefs.resolveConflicts();

    expect(canDiscardLocal).toHaveBeenCalledWith(RECORD);
    expect(seen[0].labels).not.toContain(DISCARD);
    expect(seen[0].labels).toContain('Pause syncing this file');
    expect(seen[0].text).toMatch(/linked file/i);
  });

  it('canDiscardLocal() true → offered; helper missing or throwing → not offered (fail-safe)', async () => {
    withConflictResolver({ canDiscardLocal: vi.fn(async () => true) });
    let seen = captureSelect();
    let { prefs } = loadPrefs({});
    await prefs.resolveConflicts();
    expect(seen[0].labels).toContain(DISCARD);

    withConflictResolver({});
    seen = captureSelect();
    ({ prefs } = loadPrefs({}));
    await prefs.resolveConflicts();
    expect(seen[0].labels).not.toContain(DISCARD);

    withConflictResolver({ canDiscardLocal: vi.fn(async () => { throw new Error('boom'); }) });
    seen = captureSelect();
    ({ prefs } = loadPrefs({}));
    await prefs.resolveConflicts();
    expect(seen[0].labels).not.toContain(DISCARD);
  });

  it('the picked index maps onto the filtered list (no off-by-one when Discard is hidden)', async () => {
    const resolveConflict = vi.fn(async () => ({ ok: true }));
    withConflictResolver({ canDiscardLocal: vi.fn(async () => false), resolveConflict });
    Services.prompt.select = vi.fn((win, title, text, labels, out) => {
      out.value = labels.indexOf('Pause syncing this file');
      return true;
    });
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({});
    await prefs.resolveConflicts();
    expect(resolveConflict).toHaveBeenCalledWith(RECORD, 'pause-sync', {});
  });

  it('linked-file / same-file refusals are explained in plain words', async () => {
    for (const [reason, pattern] of [['linked-file', /only copy/i], ['same-file', /same file/i]]) {
      withConflictResolver({
        canDiscardLocal: vi.fn(async () => true),
        resolveConflict: vi.fn(async () => ({ ok: false, reason })),
      });
      Services.prompt.select = vi.fn((win, title, text, labels, out) => { out.value = labels.indexOf(DISCARD); return true; });
      Services.prompt.alert = vi.fn();
      const { prefs } = loadPrefs({});
      await prefs.resolveConflicts();
      const shown = Services.prompt.alert.mock.calls.map((c) => c[2]).join('\n');
      expect(shown).toMatch(pattern);
    }
  });
});

// ─── UT-229 (ZW311-DS-02 / DS-04): plain-words refusals, watch-folder names ──
describe('UT-229: resolver dialogs name the watch folder and explain refusals (ZW311-DS-02 / DS-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Services.prompt.confirmEx = vi.fn(() => 0);
  });
  afterEach(() => { Zotero.WatchFolder = undefined; });

  function FakeFilePicker() {
    this.modeGetFolder = 2;
    this.returnOK = 0;
    this.init = vi.fn();
    this.show = vi.fn(async () => 0);
    this.file = '/Volumes/USB';
  }

  function withSuppressed(extra) {
    Zotero.WatchFolder = {
      suppressionResolver: {
        RESOLUTION_ACTION: { REINSTATE: 'reinstate', KEEP_LOCAL: 'keep-local', TRASH: 'trash', MOVE_OUTSIDE: 'move-outside' },
        COLLECTION_RESOLUTION_ACTION: {
          REINSTATE: 'reinstate-collection', KEEP_LOCAL: 'keep-local-collection',
          TRASH: 'trash-collection', MOVE_OUTSIDE: 'move-outside-collection',
        },
        isOSTrashAvailable: () => false,
        listSuppressed: () => [{ type: 'file', localPath: 'a.pdf', mappingId: 'm2' }],
        listSuppressedCollections: () => [{ type: 'collection', localPath: 'Topic', mappingId: 'm2' }],
        resolve: vi.fn(async () => ({ ok: true })),
        resolveCollection: vi.fn(async () => ({ ok: true })),
        ...extra,
      },
    };
  }

  it('a cross-volume folder refusal says: different drive, left where it is, move it by hand', async () => {
    withSuppressed({ resolveCollection: vi.fn(async () => ({ ok: false, reason: 'cross-volume' })) });
    Services.prompt.select = vi.fn((win, title, text, labels, out) => {
      out.value = labels.indexOf('Move local folder outside watch folder');
      return true;
    });
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({}, { FilePicker: FakeFilePicker });

    await prefs.resolveSuppressedFolders();

    expect(Zotero.WatchFolder.suppressionResolver.resolveCollection).toHaveBeenCalledWith(
      expect.objectContaining({ localPath: 'Topic' }), 'move-outside-collection', { targetDir: '/Volumes/USB' },
    );
    const shown = Services.prompt.alert.mock.calls.map((c) => c[2]).join('\n');
    expect(shown).toMatch(/different drive/i);
    expect(shown).toMatch(/left where it is/i);
    expect(shown).toMatch(/by hand/i);
  });

  it('a no-watch-root refusal is explained (the item\'s watch folder is no longer set up)', async () => {
    withSuppressed({ resolve: vi.fn(async () => ({ ok: false, reason: 'no-watch-root' })) });
    Services.prompt.select = vi.fn((win, title, text, labels, out) => {
      out.value = labels.indexOf('Keep local file, stop syncing it');
      return true;
    });
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({});
    await prefs.resolveSuppressed();
    const shown = Services.prompt.alert.mock.calls.map((c) => c[2]).join('\n');
    expect(shown).toMatch(/no longer set up/i);
  });

  it('suppressed file/folder prompts name the watch folder the item belongs to', async () => {
    withSuppressed({ watchRootForRecord: (r) => (r.mappingId === 'm2' ? '/B' : '/A') });
    const seen = [];
    Services.prompt.select = vi.fn((win, title, text) => { seen.push(text); return false; });
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({});
    await prefs.resolveSuppressed();
    await prefs.resolveSuppressedFolders();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('"/B"');
    expect(seen[1]).toContain('"/B"');
  });

  it('restoreTrashedFolders names each entry\'s watch folder and hands the tagged entry to the resolver', async () => {
    const entry = { name: 'Methods', originalName: 'Methods', mappingId: 'm2', watchRoot: '/B' };
    const restore = vi.fn(async () => ({ ok: true, restoredTo: 'Methods' }));
    Zotero.WatchFolder = {
      suppressionResolver: { listTrashedFolders: vi.fn(async () => [entry]), restoreTrashedFolder: restore },
    };
    const seen = [];
    Services.prompt.select = vi.fn((win, title, text, labels, out) => { seen.push(text); out.value = 0; return true; });
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({});
    await prefs.restoreTrashedFolders();
    expect(seen[0]).toContain('"/B"');
    expect(restore).toHaveBeenCalledWith(entry);
  });

  it('stopTrackingMissing / stopTrackingAllMissing forget each record under its own mapping', async () => {
    const stop = vi.fn(async () => ({ ok: true }));
    Zotero.WatchFolder = {
      suppressionResolver: {
        stopTrackingMissing: stop,
        listMissing: () => [{ localPath: 'a.pdf', mappingId: 'legacy' }, { localPath: 'a.pdf', mappingId: 'm2' }],
      },
    };
    Services.prompt.alert = vi.fn();
    const { prefs } = loadPrefs({});

    await prefs.stopTrackingMissing({ localPath: 'x.pdf', mappingId: 'm2' });
    expect(stop).toHaveBeenLastCalledWith('x.pdf', { mappingId: 'm2' });

    stop.mockClear();
    await prefs.stopTrackingAllMissing();
    expect(stop).toHaveBeenCalledWith('a.pdf', { mappingId: 'legacy' });
    expect(stop).toHaveBeenCalledWith('a.pdf', { mappingId: 'm2' });
  });

  it('the missing-file row button forgets that row\'s record (its mappingId), not the legacy one', async () => {
    const stop = vi.fn(async () => ({ ok: true }));
    Zotero.WatchFolder = {
      suppressionResolver: {
        stopTrackingMissing: stop,
        listSuppressed: () => [],
        listMissing: () => [{ localPath: 'Methods/x.pdf', mappingId: 'm2' }],
      },
    };
    Services.prompt.alert = vi.fn();
    const env = loadPrefs({});
    const buttons = [];
    env.document.createXULElement = (tag) => {
      const el = makeFakeElement(`created-${tag}`);
      if (tag === 'button') buttons.push(el);
      return el;
    };
    env.prefs.onLoad();
    await new Promise((r) => setTimeout(r, 0));

    expect(buttons).toHaveLength(1);
    const onCommand = buttons[0].addEventListener.mock.calls.find((c) => c[0] === 'command')[1];
    await onCommand();
    expect(stop).toHaveBeenCalledWith('Methods/x.pdf', { mappingId: 'm2' });
  });
});

// ─── UT-230 (PREFS-UI-02): the os_trash notice must not promise a prompt ─────
describe('UT-230: the retired os_trash notice does not promise a prompt (PREFS-UI-02)', () => {
  it('FTL: says the value is treated as "Ask me each time" without claiming the plugin asks', () => {
    const ftl = fs.readFileSync(path.resolve(__dirname, '../../locale/en-US/zotero-watch-folder.ftl'), 'utf8');
    const line = ftl.split('\n').find((l) => l.startsWith('watch-folder-pref-deletion-os-trash-warn ='));
    expect(line).toBeTruthy();
    expect(line).not.toMatch(/asks you each time/i);
    expect(line).not.toMatch(/until you pick/i);
    expect(line).toMatch(/treated as "Ask me each time"/);
    expect(line).toMatch(/pick an option below to replace it/i);
  });
});
