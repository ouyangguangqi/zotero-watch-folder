/**
 * Unit tests: prefs.js ↔ bootstrap.js `_initDefaultPrefs()` parity.
 *
 * Zotero loads the XPI-root prefs.js into the default pref branch before it
 * calls bootstrap startup() (Zotero 10.0.9 xpcom/plugins.js setDefaultPrefs);
 * `_initDefaultPrefs()` then re-applies its own `_set()` defaults. If the two
 * diverge, a prefs.js-only key sticks and a type clash is swallowed by the
 * `_set` catch (prefs.js wins), so both lists must be identical.
 *
 * Covers:
 *   both files parse completely (no unparsed _set()/pref() call)
 *   exactly 39 keys on each side, no duplicates, all under extensions.zotero.watchFolder.
 *   identical key sets and identical default values + types
 *   only types both loaders handle (boolean, string, int32)
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const BRANCH = 'extensions.zotero.watchFolder.';
const EXPECTED_KEY_COUNT = 39; // CLAUDE.md: "39 default keys" — update both together

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

function parseLiteral(raw, where) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${where}: default ${raw} is not a plain JSON literal`);
  }
}

/** [{key, value}] from the `_set("key", value);` calls inside _initDefaultPrefs(). */
function bootstrapDefaults() {
  const src = read('../../bootstrap.js');
  const start = src.indexOf('function _initDefaultPrefs()');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  const body = src.slice(start, end);
  const calls = [...body.matchAll(/^\s*_set\(\s*"([^"]+)"\s*,\s*(.+?)\s*\);/gm)]
    .map(([, key, raw]) => ({ key, value: parseLiteral(raw, `bootstrap.js _set("${key}")`) }));
  // Every `_set(` call (minus the helper's own definition) must have parsed.
  const allCalls = (body.match(/(^|[^\w])_set\(/g) || []).length - (body.match(/function _set\(/g) || []).length;
  expect(calls.length).toBe(allCalls);
  return calls;
}

/** [{key, value}] from the `pref("extensions.zotero.watchFolder.key", value);` lines. */
function prefsJsDefaults() {
  const lines = read('../../prefs.js').split('\n').filter((l) => /\bpref\(/.test(l) && !/^\s*\/\//.test(l));
  return lines.map((line) => {
    const m = /^\s*pref\(\s*"([^"]+)"\s*,\s*(.+?)\s*\);/.exec(line);
    if (!m) throw new Error(`prefs.js: unparseable line: ${line}`);
    const [, fullKey, raw] = m;
    if (!fullKey.startsWith(BRANCH)) throw new Error(`prefs.js: ${fullKey} is outside ${BRANCH}`);
    const key = fullKey.slice(BRANCH.length);
    return { key, value: parseLiteral(raw, `prefs.js ${fullKey}`) };
  });
}

const toMap = (list) => new Map(list.map(({ key, value }) => [key, value]));
const duplicates = (list) => list.map((e) => e.key).filter((k, i, all) => all.indexOf(k) !== i);

describe('prefs.js ↔ bootstrap.js _initDefaultPrefs() parity', () => {
  it(`bootstrap.js sets exactly ${EXPECTED_KEY_COUNT} distinct defaults`, () => {
    const list = bootstrapDefaults();
    expect(duplicates(list)).toEqual([]);
    expect(list.length).toBe(EXPECTED_KEY_COUNT);
  });

  it(`prefs.js declares exactly ${EXPECTED_KEY_COUNT} distinct defaults, all under ${BRANCH}`, () => {
    const list = prefsJsDefaults();
    expect(duplicates(list)).toEqual([]);
    expect(list.length).toBe(EXPECTED_KEY_COUNT);
  });

  it('both declare the same keys', () => {
    const boot = toMap(bootstrapDefaults());
    const prefs = toMap(prefsJsDefaults());
    expect([...boot.keys()].filter((k) => !prefs.has(k))).toEqual([]); // missing from prefs.js
    expect([...prefs.keys()].filter((k) => !boot.has(k))).toEqual([]); // missing from bootstrap.js
  });

  it('both declare the same default value and type for every key', () => {
    const boot = toMap(bootstrapDefaults());
    const prefs = toMap(prefsJsDefaults());
    const mismatches = [...boot].filter(([k, v]) => prefs.has(k)
      && (typeof v !== typeof prefs.get(k) || v !== prefs.get(k)))
      .map(([k, v]) => `${k}: bootstrap ${JSON.stringify(v)} vs prefs.js ${JSON.stringify(prefs.get(k))}`);
    expect(mismatches).toEqual([]);
  });

  it('uses only types both loaders handle (boolean, string, 32-bit integer)', () => {
    for (const { key, value } of [...bootstrapDefaults(), ...prefsJsDefaults()]) {
      const ok = typeof value === 'boolean' || typeof value === 'string'
        || (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647);
      expect(ok, `${key} = ${JSON.stringify(value)}`).toBe(true);
    }
  });

  it('includes the folder-list (multi-mapping) keys', () => {
    const prefs = toMap(prefsJsDefaults());
    expect(Object.fromEntries(['watchMappings', 'watchMappingsMulti', 'baselineCompletedByMapping',
      'watchRootFingerprintByMapping', 'mode3AckByMapping'].map((k) => [k, prefs.get(k)]))).toEqual({
      watchMappings: '[]',
      watchMappingsMulti: false,
      baselineCompletedByMapping: '{}',
      watchRootFingerprintByMapping: '{}',
      mode3AckByMapping: '{}',
    });
  });
});
