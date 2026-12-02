/**
 * Unit tests for the release pipeline (v3.1.1): build/updateManifest.mjs, plus
 * black-box runs of build/compat.mjs and build/package.mjs in throwaway temp
 * trees (never in the repo).
 *
 * Covers:
 *   compareVersions         — port of Mozilla's version comparator (Services.vc.compare)
 *   buildUpdateEntry        — the entry shape package.mjs writes
 *   mergeUpdateManifest     — keeps other entries verbatim, replaces same version,
 *                             null / malformed existing, newest first
 *   getUpdateEntries        — newest-first listing
 *   setMaxVersion           — latest only by default, 'all', explicit list, hashes
 *                             untouched, pinned known-bad releases (skip / throw / force)
 *   MAX_VERSION_CEILINGS / maxVersionCeiling / checkMaxVersionCeilings
 *   validateMaxVersion      — N.* / N.N.* only, no implausible majors
 *   planPackageUpdate       — add / keep (same hash) / refuse or --replace (other hash)
 *   checkBundleIdentity     — stale-bundle guard (own pluginID present, upstream id absent)
 *   compat.mjs CLI          — far-cap + pinned refusals before any write, --force,
 *                             next-step hints, lowered-cap NOTE
 *   package.mjs CLI         — deterministic XPI, published-hash guard, --replace,
 *                             ceiling guard, nothing written on refusal
 */

import { describe, it, expect, afterEach } from 'vitest';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { inflateRawSync } from 'zlib';
import { fileURLToPath } from 'url';
import {
  ADDON_ID,
  MAX_VERSION_CEILINGS,
  UPSTREAM_ADDON_ID,
  buildUpdateEntry,
  checkBundleIdentity,
  checkMaxVersionCeilings,
  compareVersions,
  getUpdateEntries,
  maxVersionCeiling,
  mergeUpdateManifest,
  parseUpdateManifest,
  planPackageUpdate,
  serializeUpdateManifest,
  setMaxVersion,
  validateMaxVersion,
  xpiFileName,
} from '../../build/updateManifest.mjs';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

// The 3.1.0 entry exactly as published (update.json on main, v3.1.0 asset).
const PUBLISHED_310 = Object.freeze({
  version: '3.1.0',
  update_link: 'https://github.com/ouyangguangqi/zotero-watch-folder/releases/download/v3.1.0/zotero-watch-folder-3.1.0.xpi',
  update_hash: 'sha256:4304762dbf018a7b082c57285e6cb53a9f925b079ae4a9d8c70905d606f2005c',
  applications: { zotero: { strict_min_version: '6.999', strict_max_version: '9.*' } },
});

function entry(version, { hash = HASH_A, max = '10.*', extra = {} } = {}) {
  return {
    ...buildUpdateEntry({
      version, hash, githubUser: 'u', githubRepo: 'r', minVersion: '6.999', maxVersion: max,
    }),
    ...extra,
  };
}

function manifestOf(...entries) {
  return { addons: { [ADDON_ID]: { updates: entries } } };
}

const versionsOf = (m) => m.addons[ADDON_ID].updates.map((e) => e.version);
const maxOf = (m, version) => m.addons[ADDON_ID].updates.find((e) => e.version === version).applications.zotero.strict_max_version;

// update.json before 3.1.1 is packaged (what main serves today) and after.
const prePackage = () => manifestOf(structuredClone(PUBLISHED_310));
const postPackage = () => manifestOf(entry('3.1.1', { max: '10.*' }), structuredClone(PUBLISHED_310), entry('3.0.0', { hash: HASH_B, max: '9.*' }));

// ─── compareVersions ─────────────────────────────────────────────────────────
describe('compareVersions (Services.vc.compare port)', () => {
  it('follows the documented nsIVersionComparator ordering', () => {
    const chain = ['1.0pre1', '1.0pre2', '1.0', '1.1pre', '1.1pre1a', '1.1pre1', '1.1pre10a', '1.1pre10'];
    for (let i = 0; i + 1 < chain.length; i++) {
      expect(compareVersions(chain[i], chain[i + 1])).toBe(-1);
      expect(compareVersions(chain[i + 1], chain[i])).toBe(1);
    }
    for (const [a, b] of [['1.0', '1.0.0'], ['1.0.0', '1.0.0.0'], ['1.1pre', '1.1pre0'], ['1.1pre0', '1.0+']]) {
      expect(compareVersions(a, b)).toBe(0);
    }
  });

  it('matches how Zotero applies strict_max_version caps', () => {
    expect(compareVersions('10.0.9', '9.*')).toBe(1);    // the 3.1.0 install failure
    expect(compareVersions('10.0.9', '10.*')).toBe(-1);
    expect(compareVersions('10.99.99', '10.*')).toBe(-1);
    expect(compareVersions('11.0', '10.*')).toBe(1);
    expect(compareVersions('10.1', '10.0.*')).toBe(1);
    expect(compareVersions('11.0-beta.3', '11.0')).toBe(-1);
    expect(compareVersions('11.0-beta.3', '11.*')).toBe(-1);
    expect(compareVersions('9999.1', '*')).toBe(-1);
  });

  it('treats missing parts as 0 and out-of-int32 numbers as 0', () => {
    expect(compareVersions('3.1', '3.1.0')).toBe(0);
    expect(compareVersions('3.1.10', '3.1.9')).toBe(1);
    expect(compareVersions('10.99999999999', '10.0')).toBe(0);
  });

  it("reads 2147483647 like '*' (why validateMaxVersion rejects it)", () => {
    expect(compareVersions('*', '2147483647')).toBe(0);
  });
});

// ─── buildUpdateEntry ────────────────────────────────────────────────────────
describe('buildUpdateEntry', () => {
  it('produces the entry shape package.mjs has always written', () => {
    expect(buildUpdateEntry({
      version: '3.1.1', hash: HASH_A, githubUser: 'ouyangguangqi', githubRepo: 'zotero-watch-folder',
      minVersion: '6.999', maxVersion: '10.*',
    })).toEqual({
      version: '3.1.1',
      update_link: 'https://github.com/ouyangguangqi/zotero-watch-folder/releases/download/v3.1.1/zotero-watch-folder-3.1.1.xpi',
      update_hash: `sha256:${HASH_A}`,
      applications: { zotero: { strict_min_version: '6.999', strict_max_version: '10.*' } },
    });
    expect(xpiFileName('3.1.1')).toBe('zotero-watch-folder-3.1.1.xpi');
  });

  it('refuses an entry without strict_max_version (omitted means "*")', () => {
    for (const maxVersion of [undefined, '']) {
      expect(() => buildUpdateEntry({
        version: '3.1.1', hash: HASH_A, githubUser: 'u', githubRepo: 'r', minVersion: '6.999', maxVersion,
      })).toThrow(/maxVersion is required/);
    }
  });

  it('refuses a missing version or a malformed hash', () => {
    const base = { version: '3.1.1', hash: HASH_A, githubUser: 'u', githubRepo: 'r', minVersion: '6.999', maxVersion: '10.*' };
    expect(() => buildUpdateEntry({ ...base, version: '' })).toThrow(/version is required/);
    expect(() => buildUpdateEntry({ ...base, hash: `sha256:${HASH_A}` })).toThrow(/hash/);
    expect(() => buildUpdateEntry({ ...base, hash: 'abc' })).toThrow(/hash/);
  });
});

// ─── mergeUpdateManifest ─────────────────────────────────────────────────────
describe('mergeUpdateManifest', () => {
  it('null / undefined existing → a single-entry manifest', () => {
    const e = entry('3.1.1');
    for (const existing of [null, undefined]) {
      expect(mergeUpdateManifest(existing, ADDON_ID, e)).toEqual(manifestOf(e));
    }
  });

  it('{} and an empty add-on block are not errors', () => {
    const e = entry('3.1.1');
    expect(mergeUpdateManifest({}, ADDON_ID, e)).toEqual(manifestOf(e));
    expect(mergeUpdateManifest({ addons: { [ADDON_ID]: {} } }, ADDON_ID, e)).toEqual(manifestOf(e));
  });

  it('keeps every other version verbatim (hash untouched) and puts the new one first', () => {
    const merged = mergeUpdateManifest(manifestOf(structuredClone(PUBLISHED_310)), ADDON_ID, entry('3.1.1'));
    expect(versionsOf(merged)).toEqual(['3.1.1', '3.1.0']);
    expect(merged.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
  });

  it('keeps unknown fields, other add-ons and top-level keys verbatim', () => {
    const old = entry('3.0.0', { hash: HASH_B, extra: { update_info_url: 'https://example.org/notes' } });
    const existing = {
      note: 'kept',
      addons: { 'other@example.org': { updates: [{ version: '1.0' }] }, [ADDON_ID]: { updates: [old] } },
    };
    const merged = mergeUpdateManifest(existing, ADDON_ID, entry('3.1.1'));
    expect(merged.note).toBe('kept');
    expect(merged.addons['other@example.org']).toEqual({ updates: [{ version: '1.0' }] });
    expect(merged.addons[ADDON_ID].updates[1]).toEqual(old);
  });

  it('replaces the entry for the same version (and only that one)', () => {
    const existing = manifestOf(entry('3.1.1', { hash: HASH_B, max: '9.*' }), structuredClone(PUBLISHED_310));
    const merged = mergeUpdateManifest(existing, ADDON_ID, entry('3.1.1', { hash: HASH_A }));
    expect(versionsOf(merged)).toEqual(['3.1.1', '3.1.0']);
    expect(merged.addons[ADDON_ID].updates[0].update_hash).toBe(`sha256:${HASH_A}`);
    expect(merged.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version).toBe('10.*');
    expect(merged.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
  });

  it('treats versions Zotero considers equal as the same version ("3.1" vs "3.1.0")', () => {
    const merged = mergeUpdateManifest(manifestOf(entry('3.1', { hash: HASH_B })), ADDON_ID, entry('3.1.0'));
    expect(versionsOf(merged)).toEqual(['3.1.0']);
  });

  it('sorts newest first, also when the existing file is unordered or the new entry is older', () => {
    const existing = manifestOf(entry('3.0.0'), entry('3.1.10'), entry('3.1.2'));
    expect(versionsOf(mergeUpdateManifest(existing, ADDON_ID, entry('3.1.9'))))
      .toEqual(['3.1.10', '3.1.9', '3.1.2', '3.0.0']);
    expect(versionsOf(mergeUpdateManifest(existing, ADDON_ID, entry('2.0.0'))))
      .toEqual(['3.1.10', '3.1.2', '3.0.0', '2.0.0']);
  });

  it('accepts update.json text and round-trips through serializeUpdateManifest', () => {
    const text = serializeUpdateManifest(manifestOf(structuredClone(PUBLISHED_310)));
    const merged = mergeUpdateManifest(text, ADDON_ID, entry('3.1.1'));
    expect(versionsOf(merged)).toEqual(['3.1.1', '3.1.0']);
    expect(JSON.parse(serializeUpdateManifest(merged))).toEqual(merged);
    expect(serializeUpdateManifest(merged).endsWith('\n')).toBe(false); // same format as before
  });

  it('never mutates its inputs', () => {
    const existing = manifestOf(structuredClone(PUBLISHED_310));
    const snapshot = structuredClone(existing);
    const e = entry('3.1.1');
    const eSnapshot = structuredClone(e);
    const merged = mergeUpdateManifest(existing, ADDON_ID, e);
    merged.addons[ADDON_ID].updates[0].version = 'changed';
    expect(existing).toEqual(snapshot);
    expect(e).toEqual(eSnapshot);
  });

  it.each([
    ['invalid JSON text', '{ "addons": ', /not valid JSON/],
    ['an empty file', '', /not valid JSON/],
    ['a non-object root', '[]', /root must be a JSON object/],
    ['non-object addons', { addons: [] }, /"addons" must be an object/],
    ['a non-object add-on block', { addons: { [ADDON_ID]: 'x' } }, /must be an object/],
    ['non-array updates', { addons: { [ADDON_ID]: { updates: {} } } }, /updates must be an array/],
    ['an entry without version', manifestOf({ update_hash: `sha256:${HASH_A}` }), /no "version" string/],
    ['a non-object entry', manifestOf('3.1.0'), /is not an object/],
    ['a non-string update_hash', manifestOf({ version: '3.0.0', update_hash: 1 }), /"update_hash" must be a string/],
    ['a non-object applications.zotero', manifestOf({ version: '3.0.0', applications: { zotero: '10.*' } }), /"applications.zotero" must be an object/],
    ['a non-string strict_max_version', manifestOf({ version: '3.0.0', applications: { zotero: { strict_max_version: 10 } } }), /strict_max_version" must be a string/],
  ])('throws (never silently discards) on %s', (_label, existing, message) => {
    expect(() => mergeUpdateManifest(existing, ADDON_ID, entry('3.1.1'))).toThrow(message);
  });

  it('only validates this add-on\'s block (other add-ons are carried verbatim)', () => {
    const existing = { addons: { 'other@example.org': { updates: 'whatever' } } };
    const merged = mergeUpdateManifest(existing, ADDON_ID, entry('3.1.1'));
    expect(merged.addons['other@example.org']).toEqual({ updates: 'whatever' });
  });

  it('throws on an invalid new entry', () => {
    expect(() => mergeUpdateManifest(null, ADDON_ID, { update_hash: 'x' })).toThrow(/no "version" string/);
  });
});

// ─── getUpdateEntries / parseUpdateManifest ─────────────────────────────────
describe('getUpdateEntries / parseUpdateManifest', () => {
  it('lists this add-on\'s entries newest first; [] when absent', () => {
    expect(getUpdateEntries(manifestOf(entry('3.0.0'), entry('3.1.1')), ADDON_ID).map((e) => e.version))
      .toEqual(['3.1.1', '3.0.0']);
    expect(getUpdateEntries(null, ADDON_ID)).toEqual([]);
    expect(getUpdateEntries({ addons: {} }, ADDON_ID)).toEqual([]);
  });

  it('parseUpdateManifest(null) is an empty manifest', () => {
    expect(parseUpdateManifest(null, ADDON_ID)).toEqual({ addons: {} });
  });
});

// ─── setMaxVersion ───────────────────────────────────────────────────────────
describe('setMaxVersion', () => {
  const three = postPackage;

  it('by default changes ONLY the latest entry; everything else is untouched', () => {
    const before = three();
    const { manifest, changes, pinned, forced } = setMaxVersion(before, ADDON_ID, '11.*');
    const [e311, e310, e300] = manifest.addons[ADDON_ID].updates;
    expect(e311).toEqual({ ...before.addons[ADDON_ID].updates[0], applications: { zotero: { strict_min_version: '6.999', strict_max_version: '11.*' } } });
    expect(e310).toEqual(PUBLISHED_310);   // 3.1.0 (Mode 2 data-loss bug) stays capped at 9.*
    expect(e300).toEqual(before.addons[ADDON_ID].updates[2]);
    expect(changes).toEqual([{ version: '3.1.1', from: '10.*', to: '11.*' }]);
    expect(pinned).toEqual([]);
    expect(forced).toEqual([]);
  });

  it('picks the latest by version, not by position', () => {
    const { manifest } = setMaxVersion(manifestOf(entry('3.0.0', { max: '9.*' }), entry('3.1.1', { max: '9.*' })), ADDON_ID, '10.*');
    expect(manifest.addons[ADDON_ID].updates.map((e) => e.applications.zotero.strict_max_version)).toEqual(['9.*', '10.*']);
    expect(versionsOf(manifest)).toEqual(['3.0.0', '3.1.1']); // order unchanged (in-place edit)
  });

  it("'all' changes every entry except a pinned known-bad release, which it skips and reports", () => {
    const { manifest, changes, pinned, forced } = setMaxVersion(three(), ADDON_ID, '11.*', { versions: 'all' });
    expect(maxOf(manifest, '3.1.1')).toBe('11.*');
    expect(maxOf(manifest, '3.0.0')).toBe('11.*');
    expect(manifest.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310); // 3.1.0 stays at 9.*
    expect(changes.map((c) => [c.version, c.from])).toEqual([['3.1.1', '10.*'], ['3.0.0', '9.*']]);
    expect(pinned).toEqual([{ version: '3.1.0', from: '9.*', ceiling: '9.*' }]);
    expect(forced).toEqual([]);
  });

  it("'all' still skips a pinned entry with force (force only applies to entries named explicitly)", () => {
    const { manifest, pinned, forced } = setMaxVersion(three(), ADDON_ID, '11.*', { versions: 'all', force: true });
    expect(manifest.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
    expect(pinned.map((p) => p.version)).toEqual(['3.1.0']);
    expect(forced).toEqual([]);
  });

  it("'all' changes a pinned entry normally while the new cap stays within its ceiling", () => {
    const { changes, pinned } = setMaxVersion(three(), ADDON_ID, '9.*', { versions: 'all' });
    expect(changes.find((c) => c.version === '3.1.0')).toEqual({ version: '3.1.0', from: '9.*', to: '9.*' });
    expect(pinned).toEqual([]);
  });

  it('an explicit list changes only those entries', () => {
    const { manifest, changes } = setMaxVersion(three(), ADDON_ID, '10.*', { versions: ['3.0.0'] });
    const [e311, e310, e300] = manifest.addons[ADDON_ID].updates;
    expect(e300).toEqual({ ...three().addons[ADDON_ID].updates[2], applications: { zotero: { strict_min_version: '6.999', strict_max_version: '10.*' } } });
    expect(e311.applications.zotero.strict_max_version).toBe('10.*');
    expect(e310).toEqual(PUBLISHED_310);
    expect(changes).toEqual([{ version: '3.0.0', from: '9.*', to: '10.*' }]);
  });

  it('refuses to raise an explicitly listed pinned entry above its ceiling (code PINNED), and never half-applies', () => {
    const before = three();
    const snapshot = structuredClone(before);
    let error;
    try {
      setMaxVersion(before, ADDON_ID, '10.*', { versions: ['3.0.0', '3.1.0'] });
    } catch (err) {
      error = err;
    }
    expect(error?.code).toBe('PINNED');
    expect(error.message).toMatch(/3\.1\.0 is pinned to strict_max_version 9\.\* at most.*refusing 10\.\*/);
    expect(before).toEqual(snapshot);
  });

  it('force does NOT lift a pinned ceiling (no override exists): an explicit list still throws PINNED', () => {
    const before = three();
    const snapshot = JSON.parse(JSON.stringify(before));
    let error = null;
    try { setMaxVersion(before, ADDON_ID, '10.*', { versions: ['3.1.0'], force: true }); } catch (e) { error = e; }
    expect(error && error.code).toBe('PINNED');
    expect(before).toEqual(snapshot);
  });

  it("'latest' on a pinned newest entry above its ceiling throws — with or without force", () => {
    expect(() => setMaxVersion(prePackage(), ADDON_ID, '10.*')).toThrow(/pinned/);
    expect(() => setMaxVersion(prePackage(), ADDON_ID, '10.*', { force: true })).toThrow(/pinned/);
  });

  it('a pinned entry can always be lowered or kept at its ceiling; "3.1" is pinned like 3.1.0', () => {
    expect(maxOf(setMaxVersion(three(), ADDON_ID, '9.*', { versions: ['3.1.0'] }).manifest, '3.1.0')).toBe('9.*');
    expect(maxOf(setMaxVersion(three(), ADDON_ID, '8.*', { versions: ['3.1.0'] }).manifest, '3.1.0')).toBe('8.*');
    expect(maxOf(setMaxVersion(three(), ADDON_ID, '9.5.*', { versions: ['3.1.0'] }).manifest, '3.1.0')).toBe('9.5.*');
    const aliased = manifestOf({ ...structuredClone(PUBLISHED_310), version: '3.1' });
    expect(() => setMaxVersion(aliased, ADDON_ID, '10.*', { versions: ['3.1'] })).toThrow(/pinned/);
  });

  it('never touches update_hash / update_link (no re-zip needed)', () => {
    const before = three();
    const { manifest } = setMaxVersion(before, ADDON_ID, '11.*', { versions: 'all' });
    manifest.addons[ADDON_ID].updates.forEach((e, i) => {
      expect(e.update_hash).toBe(before.addons[ADDON_ID].updates[i].update_hash);
      expect(e.update_link).toBe(before.addons[ADDON_ID].updates[i].update_link);
    });
    expect(manifest.addons[ADDON_ID].updates[1].update_hash).toBe(PUBLISHED_310.update_hash);
  });

  it('reports an entry already at the cap and fills a missing cap', () => {
    const { changes: same } = setMaxVersion(three(), ADDON_ID, '10.*');
    expect(same).toEqual([{ version: '3.1.1', from: '10.*', to: '10.*' }]);
    const bare = manifestOf({ version: '3.1.1', applications: { zotero: { strict_min_version: '6.999' } } });
    const { manifest, changes } = setMaxVersion(bare, ADDON_ID, '10.*');
    expect(manifest.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version).toBe('10.*');
    expect(changes).toEqual([{ version: '3.1.1', from: null, to: '10.*' }]);
  });

  it('no entries + latest → nothing to change', () => {
    expect(setMaxVersion({ addons: {} }, ADDON_ID, '10.*').changes).toEqual([]);
  });

  it('accepts update.json text and never mutates its input', () => {
    const before = three();
    const snapshot = structuredClone(before);
    setMaxVersion(before, ADDON_ID, '11.*', { versions: 'all' });
    expect(before).toEqual(snapshot);
    const { manifest } = setMaxVersion(serializeUpdateManifest(before), ADDON_ID, '11.*');
    expect(manifest.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version).toBe('11.*');
  });

  it('throws on an invalid cap, selector, unknown version or an entry without applications.zotero', () => {
    expect(() => setMaxVersion(three(), ADDON_ID, '*')).toThrow(/'\*'/);
    expect(() => setMaxVersion(three(), ADDON_ID, '10')).toThrow(/N\.\* or N\.N\.\*/);
    expect(() => setMaxVersion(three(), ADDON_ID, '2147483647.*')).toThrow(/not a plausible Zotero version/);
    expect(() => setMaxVersion(three(), ADDON_ID, '10.*', { versions: [] })).toThrow(/versions must be/);
    expect(() => setMaxVersion(three(), ADDON_ID, '10.*', { versions: 'newest' })).toThrow(/versions must be/);
    expect(() => setMaxVersion(three(), ADDON_ID, '10.*', { versions: ['3.0.0', '2.9.9'] })).toThrow(/no entry for version 2\.9\.9/);
    expect(() => setMaxVersion(manifestOf({ version: '3.1.1' }), ADDON_ID, '10.*')).toThrow(/no applications\.zotero block/);
    expect(() => setMaxVersion('{', ADDON_ID, '10.*')).toThrow(/not valid JSON/);
  });
});

// ─── MAX_VERSION_CEILINGS ────────────────────────────────────────────────────
describe('MAX_VERSION_CEILINGS / maxVersionCeiling / checkMaxVersionCeilings', () => {
  it('pins 3.1.0 (Mode 2 folder-deletion bug) to 9.* and cannot be edited at runtime', () => {
    expect(MAX_VERSION_CEILINGS).toEqual({ '3.1.0': '9.*' });
    expect(Object.isFrozen(MAX_VERSION_CEILINGS)).toBe(true);
    expect(maxVersionCeiling('3.1.0')).toBe('9.*');
    expect(maxVersionCeiling('3.1')).toBe('9.*');   // equal for Zotero
    expect(maxVersionCeiling('3.1.1')).toBe(null);
    expect(maxVersionCeiling('3.0.0')).toBe(null);
  });

  it('accepts a manifest whose pinned entries are within their ceilings', () => {
    expect(checkMaxVersionCeilings(postPackage(), ADDON_ID)).toEqual([]);
    expect(checkMaxVersionCeilings(serializeUpdateManifest(prePackage()), ADDON_ID)).toEqual([]);
    expect(checkMaxVersionCeilings(null, ADDON_ID)).toEqual([]);
    const lowered = manifestOf({ ...structuredClone(PUBLISHED_310), applications: { zotero: { strict_max_version: '8.*' } } });
    expect(checkMaxVersionCeilings(lowered, ADDON_ID)).toEqual([]);
  });

  it('flags a hand-edited pinned entry above its ceiling, also one without a cap (= *)', () => {
    const edited = (zotero) => manifestOf(entry('3.1.1'), { ...structuredClone(PUBLISHED_310), applications: zotero });
    expect(checkMaxVersionCeilings(edited({ zotero: { strict_max_version: '11.*' } }), ADDON_ID))
      .toEqual([{ version: '3.1.0', max: '11.*', ceiling: '9.*' }]);
    expect(checkMaxVersionCeilings(edited({ zotero: { strict_min_version: '6.999' } }), ADDON_ID))
      .toEqual([{ version: '3.1.0', max: null, ceiling: '9.*' }]);
    const noApplications = { ...structuredClone(PUBLISHED_310) };
    delete noApplications.applications;
    expect(checkMaxVersionCeilings(manifestOf(noApplications), ADDON_ID))
      .toEqual([{ version: '3.1.0', max: null, ceiling: '9.*' }]);
  });

  it('ignores versions without a ceiling and throws on a malformed update.json', () => {
    expect(checkMaxVersionCeilings(manifestOf(entry('3.1.1', { max: '99.*' })), ADDON_ID)).toEqual([]);
    expect(() => checkMaxVersionCeilings('{', ADDON_ID)).toThrow(/not valid JSON/);
  });

  it("the repo's update.json respects every ceiling", () => {
    const served = readFileSync(new URL('../../update.json', import.meta.url), 'utf-8');
    expect(checkMaxVersionCeilings(served, ADDON_ID)).toEqual([]);
  });
});

// ─── validateMaxVersion ──────────────────────────────────────────────────────
describe('validateMaxVersion', () => {
  it.each(['10.*', '10.0.*', '11.*', '9.*', '999.*'])('accepts %s', (v) => {
    expect(validateMaxVersion(v)).toEqual({ ok: true, value: v });
  });

  it.each(['*', '', '10', 'abc', '10.*.*', '10.0.0', '10.0', ' 10.*', '10.* ', '10.x', '*.*', '1.2.3.*', '99999999999.*'])(
    'rejects %j', (v) => {
      const r = validateMaxVersion(v);
      expect(r.ok).toBe(false);
      expect(typeof r.error).toBe('string');
    },
  );

  it.each(['1000.*', '2147483647.*', '2147483648.*', '1000.0.*', '0001000.*'])(
    'rejects the implausible major in %j (2147483647 reads as "*")', (v) => {
      expect(validateMaxVersion(v)).toEqual({ ok: false, error: expect.stringMatching(/not a plausible Zotero version/) });
    },
  );

  it('rejects non-strings', () => {
    for (const v of [undefined, null, 10, {}]) expect(validateMaxVersion(v).ok).toBe(false);
  });
});

// ─── planPackageUpdate ───────────────────────────────────────────────────────
describe('planPackageUpdate (published-hash guard)', () => {
  it('no entry for this version → add it; every other entry verbatim', () => {
    const plan = planPackageUpdate(prePackage(), ADDON_ID, entry('3.1.1'));
    expect(plan.action).toBe('add');
    expect(plan.previous).toBe(null);
    expect(versionsOf(plan.manifest)).toEqual(['3.1.1', '3.1.0']);
    expect(plan.manifest.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
    expect(planPackageUpdate(null, ADDON_ID, entry('3.1.1')).manifest).toEqual(manifestOf(entry('3.1.1')));
  });

  it('same hash (unchanged tree) → keep update.json exactly as it is', () => {
    const existing = postPackage();
    const plan = planPackageUpdate(existing, ADDON_ID, entry('3.1.1'));
    expect(plan.action).toBe('keep');
    expect(plan.manifest).toEqual(existing);
    expect(plan.previous).toEqual(existing.addons[ADDON_ID].updates[0]);
    expect(plan.differences).toEqual([]);
  });

  it('same hash but a cap changed via compat → keep the published entry and report the difference', () => {
    const existing = manifestOf(entry('3.1.1', { max: '9.*' }), structuredClone(PUBLISHED_310));
    const plan = planPackageUpdate(existing, ADDON_ID, entry('3.1.1', { max: '10.*' }));
    expect(plan.action).toBe('keep');
    expect(maxOf(plan.manifest, '3.1.1')).toBe('9.*');
    expect(plan.differences).toEqual([{ field: 'strict_max_version', kept: '9.*', built: '10.*' }]);
  });

  it('another hash → refuses (code HASH_CHANGED) without replace', () => {
    const existing = postPackage();
    const snapshot = structuredClone(existing);
    let error;
    try {
      planPackageUpdate(existing, ADDON_ID, entry('3.1.1', { hash: HASH_B }));
    } catch (err) {
      error = err;
    }
    expect(error?.code).toBe('HASH_CHANGED');
    expect(error.message).toContain(`already has 3.1.1 with another hash (sha256:${HASH_A})`);
    expect(error.message).toContain(`this build is sha256:${HASH_B}`);
    expect(existing).toEqual(snapshot);
  });

  it('another hash + replace → replaces only that entry', () => {
    const plan = planPackageUpdate(postPackage(), ADDON_ID, entry('3.1.1', { hash: HASH_B, max: '11.*' }), { replace: true });
    expect(plan.action).toBe('replace');
    expect(plan.previous.update_hash).toBe(`sha256:${HASH_A}`);
    expect(plan.manifest.addons[ADDON_ID].updates[0].update_hash).toBe(`sha256:${HASH_B}`);
    expect(plan.manifest.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
    expect(versionsOf(plan.manifest)).toEqual(['3.1.1', '3.1.0', '3.0.0']);
  });

  it('compares versions like Zotero, and an equal-version duplicate with another (or no) hash still refuses', () => {
    expect(() => planPackageUpdate(manifestOf(entry('3.1', { hash: HASH_B })), ADDON_ID, entry('3.1.0'))).toThrow(/another hash/);
    const dupes = manifestOf(entry('3.1.1'), entry('3.1.1.0', { hash: HASH_B }));
    expect(() => planPackageUpdate(dupes, ADDON_ID, entry('3.1.1'))).toThrow(/3\.1\.1\.0 with another hash/);
    const noHash = entry('3.1.1');
    delete noHash.update_hash;
    expect(() => planPackageUpdate(manifestOf(noHash), ADDON_ID, entry('3.1.1'))).toThrow(/another hash \(none\)/);
  });

  it('throws on a malformed update.json or new entry', () => {
    expect(() => planPackageUpdate('{', ADDON_ID, entry('3.1.1'))).toThrow(/not valid JSON/);
    expect(() => planPackageUpdate(null, ADDON_ID, { update_hash: 'x' })).toThrow(/no "version" string/);
  });
});

// ─── checkBundleIdentity ─────────────────────────────────────────────────────
describe('checkBundleIdentity (stale-bundle guard)', () => {
  const register = (id) => `await Zotero.PreferencePanes.register({\n  pluginID: "${id}",\n  src: rootURI + "content/preferences.xhtml"\n});`;

  it('accepts a bundle that registers the pane under this fork\'s id', () => {
    expect(checkBundleIdentity(`// Bundled with esbuild\n${register(ADDON_ID)}`)).toEqual([]);
  });

  it('accepts other quoting / minified spacing of the same pluginID', () => {
    expect(checkBundleIdentity(`register({pluginID:'${ADDON_ID}'})`)).toEqual([]);
  });

  it('rejects the stale upstream-branch bundle (upstream pluginID)', () => {
    const problems = checkBundleIdentity(register(UPSTREAM_ADDON_ID));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/does not register its preference pane/);
    expect(problems[1]).toContain(UPSTREAM_ADDON_ID);
  });

  it('rejects a bundle without any pluginID, an empty bundle, and a stray upstream id', () => {
    expect(checkBundleIdentity('console.log(1);')).toHaveLength(1);
    expect(checkBundleIdentity('')).toEqual(['the bundle is empty']);
    expect(checkBundleIdentity(undefined)).toEqual(['the bundle is empty']);
    expect(checkBundleIdentity(`${register(ADDON_ID)}\nconst other = "${UPSTREAM_ADDON_ID}";`)).toHaveLength(1);
  });

  it('does not accept the id as a mere substring of another pluginID', () => {
    expect(checkBundleIdentity(`register({ pluginID: "x${ADDON_ID}" })`)).toHaveLength(1);
    expect(checkBundleIdentity(`register({ pluginID: "${ADDON_ID}x" })`)).toHaveLength(1);
  });

  it('the current source passes: content/index.mjs uses this pluginID form and no content/*.mjs names the upstream id', () => {
    const contentDir = fileURLToPath(new URL('../../content/', import.meta.url));
    const sources = readdirSync(contentDir).filter((f) => f.endsWith('.mjs'))
      .map((f) => readFileSync(contentDir + f, 'utf-8'));
    expect(checkBundleIdentity(sources.join('\n'))).toEqual([]);
  });
});

// ─── CLI runs in throwaway temp trees ────────────────────────────────────────
// Each test copies build/{compat,package,updateManifest}.mjs into a fresh temp
// dir (the scripts resolve every path from their own location) and runs them
// with node, so nothing in the repo is ever written.
const REPO_DIR = fileURLToPath(new URL('../../', import.meta.url));
const CLI_TIMEOUT = 30000;
const scratchDirs = [];

function scratchTree() {
  const dir = mkdtempSync(path.join(tmpdir(), 'zwf-build-test-'));
  scratchDirs.push(dir);
  mkdirSync(path.join(dir, 'build'));
  for (const f of ['compat.mjs', 'package.mjs', 'updateManifest.mjs']) {
    copyFileSync(path.join(REPO_DIR, 'build', f), path.join(dir, 'build', f));
  }
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    // Unlink the node_modules link FIRST, so the cleanup can never reach the
    // repo's real node_modules.
    const link = path.join(dir, 'node_modules');
    try {
      if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
    } catch { /* no link */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function runScript(dir, script, args = []) {
  const r = spawnSync(process.execPath, [path.join(dir, 'build', script), ...args], {
    cwd: dir,
    encoding: 'utf-8',
    env: { ...process.env, NODE_OPTIONS: undefined, GITHUB_USERNAME: undefined, GITHUB_REPO: undefined },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, output: `${r.stdout}${r.stderr}` };
}

function pluginManifest({ version = '3.1.1', max = '10.*' } = {}) {
  return `${JSON.stringify({
    manifest_version: 2,
    name: 'Zotero Watch Folder (test)',
    version,
    applications: {
      zotero: {
        id: ADDON_ID,
        update_url: 'https://example.org/update.json',
        strict_min_version: '6.999',
        strict_max_version: max,
      },
    },
  }, null, 2)}\n`;
}

function readFiles(dir, names) {
  return Object.fromEntries(names.map((n) => {
    const p = path.join(dir, n);
    return [n, existsSync(p) ? readFileSync(p).toString('base64') : null];
  }));
}

// ─── compat.mjs ──────────────────────────────────────────────────────────────
describe('compat.mjs CLI (temp tree)', { timeout: CLI_TIMEOUT }, () => {
  function compatTree({ manifestMax = '10.*', update } = {}) {
    const dir = scratchTree();
    writeFileSync(path.join(dir, 'manifest.json'), pluginManifest({ max: manifestMax }));
    if (update !== undefined) writeFileSync(path.join(dir, 'update.json'), serializeUpdateManifest(update));
    return dir;
  }
  const FILES = ['manifest.json', 'update.json'];
  const readManifestMax = (dir) => JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf-8')).applications.zotero.strict_max_version;
  const readUpdate = (dir) => JSON.parse(readFileSync(path.join(dir, 'update.json'), 'utf-8'));

  it.each(['12.*', '99.*', '111.*'])('refuses the far cap %s before writing anything (policy note printed)', (cap) => {
    const dir = compatTree({ update: prePackage() });
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'compat.mjs', [cap]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${cap} is more than one major above the current cap (manifest.json 10.*, newest update.json entry 3.1.0 9.*)`);
    expect(r.stderr).toContain('--force');
    expect(r.stderr).toContain("Zotero's policy");
    expect(r.stderr).toContain('Nothing was written.');
    expect(readFiles(dir, FILES)).toEqual(before);
  });

  it.each(['2147483647.*', '1000.*'])('refuses the implausible cap %s (nothing written)', (cap) => {
    const dir = compatTree({ update: postPackage() });
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'compat.mjs', [cap]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not a plausible Zotero version/);
    expect(readFiles(dir, FILES)).toEqual(before);
  });

  it('--force writes a far cap, with a warning', () => {
    const dir = compatTree({ update: postPackage() });
    const r = runScript(dir, 'compat.mjs', ['12.*', '--force']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('WARNING: --force: 12.* is more than one major above the current cap');
    expect(readManifestMax(dir)).toBe('12.*');
    expect(maxOf(readUpdate(dir), '3.1.1')).toBe('12.*');
  });

  it("measures 'far' from the higher of manifest.json's cap and the newest entry's cap", () => {
    const dir = compatTree({ update: manifestOf(entry('3.1.1', { max: '11.*' }), structuredClone(PUBLISHED_310)) });
    const r = runScript(dir, 'compat.mjs', ['12.*']);
    expect(r.status).toBe(0);
    expect(readManifestMax(dir)).toBe('12.*');
    expect(maxOf(readUpdate(dir), '3.1.1')).toBe('12.*');
  });

  it('before packaging: edits manifest.json only, prints the full build order, and no widen hint for pinned 3.1.0', () => {
    const dir = compatTree({ update: prePackage() });
    const updateBefore = readFiles(dir, ['update.json']);
    const r = runScript(dir, 'compat.mjs', ['11.*']);
    expect(r.status).toBe(0);
    expect(readManifestMax(dir)).toBe('11.*');
    expect(readFiles(dir, ['update.json'])).toEqual(updateBefore);
    expect(r.stdout).toContain('npm run build && npm run bundle && npm run package adds 3.1.1 with 11.*.');
    expect(r.stdout).not.toContain('--versions=3.1.0');
    expect(r.stdout).toContain('3.1.0 is a pinned known-bad release (never above 9.*)');
  });

  it('still prints the --versions hint when the newest entry is NOT pinned', () => {
    const dir = compatTree({ update: manifestOf(entry('3.0.0', { max: '10.*' })) });
    const r = runScript(dir, 'compat.mjs', ['11.*']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("npm run compat -- '11.*' --versions=3.0.0");
  });

  it('--all widens every entry but skips (and reports) pinned 3.1.0', () => {
    const dir = compatTree({ update: postPackage() });
    const r = runScript(dir, 'compat.mjs', ['11.*', '--all']);
    expect(r.status).toBe(0);
    const after = readUpdate(dir);
    expect(after.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
    expect(maxOf(after, '3.1.1')).toBe('11.*');
    expect(maxOf(after, '3.0.0')).toBe('11.*');
    expect(readManifestMax(dir)).toBe('11.*');
    expect(r.stdout).toContain('3.1.0: 9.* (pinned, never above 9.*: skipped)');
    expect(r.stdout).toContain('WARNING: --all also changed OLD releases (3.0.0)');
  });

  it('--versions=3.1.0 above its ceiling is refused, and --force does NOT override it (nothing written)', () => {
    const dir = compatTree({ update: postPackage() });
    const before = readFiles(dir, FILES);
    for (const extra of [[], ['--force']]) {
      const refused = runScript(dir, 'compat.mjs', ['10.*', '--versions=3.1.0', ...extra]);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/3\.1\.0 is pinned to strict_max_version 9\.\* at most/);
      expect(refused.stderr).toContain('no command-line override');
      expect(refused.stderr).toContain('Nothing was written.');
      expect(readFiles(dir, FILES)).toEqual(before);
    }
  });

  it('refuses to write an update.json whose pinned entry was hand-edited above its ceiling; lowering it works', () => {
    const edited = postPackage();
    edited.addons[ADDON_ID].updates[1].applications.zotero.strict_max_version = '11.*';
    const dir = compatTree({ update: edited });
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'compat.mjs', ['11.*']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("3.1.0: strict_max_version 11.* is above 9.*; lower it first: npm run compat -- '9.*' --versions=3.1.0");
    expect(readFiles(dir, FILES)).toEqual(before);

    const fix = runScript(dir, 'compat.mjs', ['9.*', '--versions=3.1.0']);
    expect(fix.status).toBe(0);
    expect(maxOf(readUpdate(dir), '3.1.0')).toBe('9.*');
  });

  it('warns (update.json not written) when the existing update.json already breaks a ceiling', () => {
    const edited = prePackage();
    edited.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version = '10.*';
    const dir = compatTree({ update: edited });
    const updateBefore = readFiles(dir, ['update.json']);
    const r = runScript(dir, 'compat.mjs', ['11.*']);
    expect(r.status).toBe(0);
    expect(readManifestMax(dir)).toBe('11.*');
    expect(readFiles(dir, ['update.json'])).toEqual(updateBefore);
    expect(r.stdout.replace(/\s+/g, ' ')).toContain('WARNING: update.json entry 3.1.0 is at 10.*, above its ceiling 9.* (known-bad release);'
      + " npm run package refuses until it is lowered: npm run compat -- '9.*' --versions=3.1.0");
  });

  it('lowering: the NOTE says it only stops update offers (never narrows installs) and to ship a higher version', () => {
    const dir = compatTree({ update: postPackage() });
    const r = runScript(dir, 'compat.mjs', ['9.*', '--versions=3.1.1']);
    expect(r.status).toBe(0);
    expect(maxOf(readUpdate(dir), '3.1.1')).toBe('9.*');
    expect(readManifestMax(dir)).toBe('10.*');
    const note = r.stdout.replace(/\s+/g, ' ');
    expect(note).toContain('NOTE: lowered the cap for 3.1.1.');
    expect(note).toContain("Lowering never narrows an installed copy, and does not block a fresh install that the XPI's own manifest already allows");
    expect(note).toContain('it only stops this version being offered as an update on the excluded Zotero versions (and undoes an earlier widening)');
    expect(note).toContain('--versions leaves manifest.json alone.');
    expect(note).toContain('To pull a bad release, ship a higher version.');
    expect(note).not.toContain('affects fresh installs');
  });
});

// ─── package.mjs ─────────────────────────────────────────────────────────────
describe('package.mjs CLI (temp tree)', { timeout: CLI_TIMEOUT }, () => {
  const XPI = xpiFileName('3.1.1');
  const FILES = [XPI, 'update.json'];
  const ROOT_FILES = {
    'bootstrap.js': '// bootstrap\n',
    'prefs.js': 'pref("extensions.zotero.watchFolder.enabled", false);\n',
  };
  const DIST_ONLY = {
    'content/scripts/watchFolder.js': `Zotero.PreferencePanes.register({ pluginID: "${ADDON_ID}" });\n`,
    'locale/en-US/zotero-watch-folder.ftl': 'watch-folder-title = Watch Folder\n',
  };

  /** A minimal built tree: root files == dist/ files, a bundle with our pluginID, node_modules linked for archiver. */
  function packageTree({ update = prePackage() } = {}) {
    const dir = scratchTree();
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '3.1.1' }));
    for (const [name, text] of Object.entries({ 'manifest.json': pluginManifest(), ...ROOT_FILES, ...DIST_ONLY })) {
      if (!(name in DIST_ONLY)) writeFileSync(path.join(dir, name), text);
      mkdirSync(path.dirname(path.join(dir, 'dist', name)), { recursive: true });
      writeFileSync(path.join(dir, 'dist', name), text);
    }
    if (update !== null) writeFileSync(path.join(dir, 'update.json'), serializeUpdateManifest(update));
    symlinkSync(path.join(REPO_DIR, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    return dir;
  }
  const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
  const readUpdate = (dir) => JSON.parse(readFileSync(path.join(dir, 'update.json'), 'utf-8'));
  const touchDist = (dir, date) => {
    const walk = (d) => readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      utimesSync(p, date, date);
    });
    walk(path.join(dir, 'dist'));
  };

  // Central-directory reader: name, DOS time/date, inflated data per entry.
  function readZip(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0 && eocd < 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) eocd = i;
    expect(eocd).toBeGreaterThanOrEqual(0);
    const entries = [];
    let p = buf.readUInt32LE(eocd + 16);
    for (let i = 0; i < buf.readUInt16LE(eocd + 10); i++) {
      expect(buf.readUInt32LE(p)).toBe(0x02014b50);
      const method = buf.readUInt16LE(p + 10);
      const nameLen = buf.readUInt16LE(p + 28);
      const local = buf.readUInt32LE(p + 42);
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + buf.readUInt32LE(p + 20));
      entries.push({
        name: buf.toString('utf8', p + 46, p + 46 + nameLen),
        time: buf.readUInt16LE(p + 12),
        date: buf.readUInt16LE(p + 14),
        data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw),
      });
      p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return entries;
  }

  it('first packaging adds the entry (hash = the XPI), keeps 3.1.0 verbatim', () => {
    const dir = packageTree();
    const r = runScript(dir, 'package.mjs');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Added entry 3.1.1');
    const after = readUpdate(dir);
    expect(versionsOf(after)).toEqual(['3.1.1', '3.1.0']);
    expect(after.addons[ADDON_ID].updates[0]).toEqual(buildUpdateEntry({
      version: '3.1.1', hash: sha256(readFileSync(path.join(dir, XPI))), githubUser: 'ouyangguangqi',
      githubRepo: 'zotero-watch-folder', minVersion: '6.999', maxVersion: '10.*',
    }));
    expect(after.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
  });

  it('creates update.json when there is none', () => {
    const dir = packageTree({ update: null });
    expect(runScript(dir, 'package.mjs').status).toBe(0);
    expect(versionsOf(readUpdate(dir))).toEqual(['3.1.1']);
  });

  it('the XPI is deterministic: every entry dated 1980-01-01 00:00, all dist/ files round-trip', () => {
    const dir = packageTree();
    touchDist(dir, new Date('2026-11-30T12:34:56Z'));
    expect(runScript(dir, 'package.mjs').status).toBe(0);
    const entries = readZip(readFileSync(path.join(dir, XPI)));
    for (const e of entries) {
      expect([e.name, e.time, e.date]).toEqual([e.name, 0, (1 << 5) | 1]); // DOS 1980-01-01 00:00:00
    }
    const files = { 'manifest.json': pluginManifest(), ...ROOT_FILES, ...DIST_ONLY };
    expect(entries.filter((e) => !e.name.endsWith('/')).map((e) => e.name).sort()).toEqual(Object.keys(files).sort());
    for (const e of entries.filter((x) => !x.name.endsWith('/'))) expect(e.data.toString('utf-8')).toBe(files[e.name]);
    expect(entries.filter((e) => e.name.endsWith('/')).map((e) => e.name).sort())
      .toEqual(['content/', 'content/scripts/', 'locale/', 'locale/en-US/']);
  });

  it('re-packaging an unchanged tree (new mtimes) gives the same bytes and leaves update.json alone', () => {
    const dir = packageTree();
    touchDist(dir, new Date('2026-11-30T00:00:00Z'));
    expect(runScript(dir, 'package.mjs').status).toBe(0);
    const first = readFiles(dir, FILES);
    touchDist(dir, new Date('2026-12-01T08:00:00Z'));
    const r = runScript(dir, 'package.mjs');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('update.json already has 3.1.1 with this exact hash (unchanged tree): left as is.');
    expect(readFiles(dir, FILES)).toEqual(first);
  });

  it('refuses (exit 1, nothing written) a changed tree for a version update.json already has; --replace replaces it', () => {
    const dir = packageTree();
    expect(runScript(dir, 'package.mjs').status).toBe(0);
    const first = readFiles(dir, FILES);
    const oldHash = readUpdate(dir).addons[ADDON_ID].updates[0].update_hash;
    writeFileSync(path.join(dir, 'dist/content/scripts/watchFolder.js'), `${DIST_ONLY['content/scripts/watchFolder.js']}// changed\n`);

    const refused = runScript(dir, 'package.mjs');
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(`update.json already has 3.1.1 with another hash (${oldHash})`);
    expect(refused.stderr).toContain('Bump the version');
    expect(refused.stderr).toContain('npm run package -- --replace');
    expect(refused.stderr).toContain('Nothing was written.');
    expect(readFiles(dir, FILES)).toEqual(first);

    const replaced = runScript(dir, 'package.mjs', ['--replace']);
    expect(replaced.status).toBe(0);
    expect(replaced.stdout).toContain('Replaced (--replace) entry 3.1.1');
    expect(replaced.stdout).toContain(`The replaced 3.1.1 entry had ${oldHash}`);
    const after = readUpdate(dir);
    expect(after.addons[ADDON_ID].updates[0].update_hash).toBe(`sha256:${sha256(readFileSync(path.join(dir, XPI)))}`);
    expect(after.addons[ADDON_ID].updates[0].update_hash).not.toBe(oldHash);
    expect(after.addons[ADDON_ID].updates[1]).toEqual(PUBLISHED_310);
  });

  it('keeps a same-hash entry whose cap was changed with compat, and says so', () => {
    const dir = packageTree();
    expect(runScript(dir, 'package.mjs').status).toBe(0);
    const lowered = readUpdate(dir);
    lowered.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version = '9.*';
    writeFileSync(path.join(dir, 'update.json'), serializeUpdateManifest(lowered));
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'package.mjs');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Kept strict_max_version 9.* (this build would write 10.*).');
    expect(readFiles(dir, FILES)).toEqual(before);
  });

  it('refuses (nothing written) when update.json declares pinned 3.1.0 beyond 9.*', () => {
    const edited = prePackage();
    edited.addons[ADDON_ID].updates[0].applications.zotero.strict_max_version = '10.*';
    const dir = packageTree({ update: edited });
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'package.mjs');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("3.1.0: strict_max_version 10.* is above 9.*; lower it: npm run compat -- '9.*' --versions=3.1.0");
    expect(r.stderr).toContain('Nothing was written.');
    expect(readFiles(dir, FILES)).toEqual(before);
    expect(before[XPI]).toBe(null);
  });

  it('refuses an unknown argument (nothing written)', () => {
    const dir = packageTree();
    const before = readFiles(dir, FILES);
    const r = runScript(dir, 'package.mjs', ['--replce']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown argument --replce');
    expect(readFiles(dir, FILES)).toEqual(before);
  });
});
