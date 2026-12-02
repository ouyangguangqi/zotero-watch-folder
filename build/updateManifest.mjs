/**
 * Zotero Watch Folder - release-manifest helpers (pure: no I/O, no globals,
 * never mutates its inputs).
 *
 * Used by build/package.mjs (merge this version's entry into update.json, the
 * pre-zip stale-bundle guard, the published-hash guard and the ceiling check)
 * and build/compat.mjs (widen/narrow strict_max_version of already-published
 * entries without re-zipping).
 *
 * Why update.json keeps history: Zotero picks the entry whose version equals
 * the installed (or being-installed) XPI's version and applies its
 * compatibility range (gecko AddonUpdateChecker.sys.mjs getCompatibilityUpdate).
 * So an already-published XPI can be made installable on a new Zotero major
 * later by widening ITS entry — but only if that entry still exists, and only
 * if its update_hash is left alone (re-packaging a published version with any
 * change, e.g. a widened manifest.json, gives a new hash → ERROR_INCORRECT_HASH
 * for anyone offered it).
 */

export const ADDON_ID = 'zotero-watch-folder@ouyangguangqi.github.io';
// The upstream add-on this fork was cut from. A bundle built from an
// upstream-contribution branch carries this id as its pref-pane pluginID.
export const UPSTREAM_ADDON_ID = 'watch-folder@zotero-plugin.org';

/**
 * Hard ceilings for KNOWN-BAD releases: version → the highest
 * strict_max_version its update.json entry may ever declare.
 *
 * 3.1.0 has the Mode 2 folder-deletion bug (Zotero's echo of a collection
 * rename could make it "roll back" by deleting the renamed folder; fixed in
 * 3.1.1), so it must never be declared compatible beyond 9.*. Widening its
 * entry would make Zotero re-enable every installed (disabled) 3.1.0 on the
 * newer Zotero at the next background update check — applyCompatibilityUpdate
 * widens the stored range — and run that code again.
 *
 * Enforced by setMaxVersion ('all' skips these entries; 'latest' or an
 * explicit list throws — there is NO command-line override: a ceiling changes
 * only by editing this table in a reviewed commit), compat.mjs and package.mjs
 * (checkMaxVersionCeilings: never write an update.json that exceeds one).
 * Versions are matched like Zotero compares them ('3.1' is 3.1.0).
 */
export const MAX_VERSION_CEILINGS = Object.freeze({ '3.1.0': '9.*' });

// validateMaxVersion: a cap major above this is a typo, not a Zotero version
// (and 2147483647 even compares equal to '*' in Zotero's comparator).
const MAX_PLAUSIBLE_MAJOR = 999;

/**
 * Printed by the compat tool (also when it refuses a far cap): whether a Zotero
 * major is open for plugin testing can't be detected automatically.
 */
export const MAX_VERSION_POLICY_NOTE = [
    "Zotero's policy (zotero-docs dev/zotero_11_for_developers, 2026-11-28): a plugin that declares",
    "compatibility with a Zotero version that isn't yet available for plugin testing, or no maximum",
    "at all ('*'), will be disabled. Declare only a major you have tested on its feature-frozen beta.",
    'strict_max_version is also mandatory in manifest.json (Zotero rejects the install:',
    "'applications.zotero.strict_max_version not provided', gecko Extension.sys.mjs), and an",
    "update.json entry without it means '*'.",
].join('\n');

const INT32_MAX = 2147483647;
const INT32_MIN = -2147483648;

// ---------------------------------------------------------------------------
// Mozilla version comparison
// ---------------------------------------------------------------------------

// ns_strtol: base-10 strtol (leading whitespace, optional sign); a value
// outside int32 reads as 0. Returns [value, endIndex]; no digits → [0, start].
function _strtol(s, start) {
    let i = start;
    while (i < s.length && ' \t\n\v\f\r'.includes(s[i])) i++;
    let sign = 1;
    if (s[i] === '+' || s[i] === '-') {
        if (s[i] === '-') sign = -1;
        i++;
    }
    let j = i;
    while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
    if (j === i) return [0, start];
    const n = sign * Number(s.slice(i, j));
    return [n > INT32_MAX || n < INT32_MIN ? 0 : n, j];
}

// ParseVP: one dot-separated part → <numA><strB><numC><extraD>. strB/extraD
// are null when absent ('' is a present-but-empty strB, which sorts first).
function _parsePart(part) {
    const vp = { numA: 0, strB: null, numC: 0, extraD: null };
    if (part === '*') {
        vp.numA = INT32_MAX;
        return vp;
    }
    const [numA, end] = _strtol(part, 0);
    vp.numA = numA;
    const rest = part.slice(end);
    if (rest === '') return vp;
    if (rest[0] === '+') {
        vp.numA = numA + 1;
        vp.strB = 'pre';
        return vp;
    }
    const numStart = rest.search(/[0-9+-]/);
    if (numStart < 0) {
        vp.strB = rest;
        return vp;
    }
    vp.strB = rest.slice(0, numStart);
    const [numC, end2] = _strtol(rest, numStart);
    vp.numC = numC;
    vp.extraD = end2 < rest.length ? rest.slice(end2) : null;
    return vp;
}

function _cmpNum(a, b) {
    return a < b ? -1 : (a === b ? 0 : 1);
}

// Any string sorts BEFORE no string (so '10.0-beta.3' < '10.0').
function _cmpStr(a, b) {
    if (a === null) return b === null ? 0 : 1;
    if (b === null) return -1;
    return a < b ? -1 : (a === b ? 0 : 1);
}

/**
 * Compare two version strings exactly like Zotero's Services.vc.compare
 * (port of mozilla::CompareVersions, xpcom/base/nsVersionComparator.cpp,
 * ESR 140). Missing parts are 0 ('3.1' == '3.1.0'), '*' is +infinity,
 * '10.0-beta.3' < '10.0' < '10.*'.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1}
 */
export function compareVersions(a, b) {
    const pa = String(a).split('.');
    const pb = String(b).split('.');
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
        const va = _parsePart(pa[i] ?? '');
        const vb = _parsePart(pb[i] ?? '');
        const r = _cmpNum(va.numA, vb.numA) || _cmpStr(va.strB, vb.strB)
            || _cmpNum(va.numC, vb.numC) || _cmpStr(va.extraD, vb.extraD);
        if (r) return r;
    }
    return 0;
}

// ---------------------------------------------------------------------------
// update.json
// ---------------------------------------------------------------------------

function _isObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Mirrors the type checks of Zotero's update.json parser (gecko
// AddonUpdateChecker.sys.mjs parseJSONManifest). ONE bad entry there makes
// Zotero reject the WHOLE manifest for this add-on (no updates, no
// compatibility widening for any version), so a bad entry is a hard error.
function _assertEntryShape(entry, where) {
    if (!_isObject(entry)) throw new Error(`${where} is not an object`);
    if (typeof entry.version !== 'string' || !entry.version) {
        throw new Error(`${where} has no "version" string`);
    }
    for (const key of ['update_link', 'update_hash', 'update_info_url']) {
        if (key in entry && typeof entry[key] !== 'string') {
            throw new Error(`${where} (${entry.version}): "${key}" must be a string`);
        }
    }
    if ('uninstall' in entry && typeof entry.uninstall !== 'boolean') {
        throw new Error(`${where} (${entry.version}): "uninstall" must be a boolean`);
    }
    if (!('applications' in entry)) return;
    if (!_isObject(entry.applications)) {
        throw new Error(`${where} (${entry.version}): "applications" must be an object`);
    }
    if (!('zotero' in entry.applications)) return;
    const zotero = entry.applications.zotero;
    if (!_isObject(zotero)) {
        throw new Error(`${where} (${entry.version}): "applications.zotero" must be an object`);
    }
    for (const key of ['strict_min_version', 'strict_max_version', 'advisory_max_version']) {
        if (key in zotero && typeof zotero[key] !== 'string') {
            throw new Error(`${where} (${entry.version}): "applications.zotero.${key}" must be a string`);
        }
    }
}

function _newestFirst(entries) {
    return entries.slice().sort((x, y) => compareVersions(y.version, x.version));
}

/**
 * Parse and validate an update manifest. Only `addons[addonId]` is validated;
 * anything else is carried through verbatim.
 *
 * @param {string|object|null|undefined} input - update.json text, parsed JSON,
 *   or null/undefined for "no update.json yet".
 * @param {string} addonId
 * @returns {object} a deep copy (`{ addons: {} }` for null/undefined)
 * @throws {Error} on invalid JSON or a shape Zotero's parser would reject
 */
export function parseUpdateManifest(input, addonId) {
    if (input === null || input === undefined) return { addons: {} };
    let data = input;
    if (typeof input === 'string') {
        try {
            data = JSON.parse(input);
        } catch (err) {
            throw new Error(`update.json is not valid JSON (${err.message})`);
        }
    }
    if (!_isObject(data)) throw new Error('update.json: the root must be a JSON object');
    if ('addons' in data) {
        if (!_isObject(data.addons)) throw new Error('update.json: "addons" must be an object');
        if (addonId in data.addons) {
            const where = `update.json addons["${addonId}"]`;
            const addon = data.addons[addonId];
            if (!_isObject(addon)) throw new Error(`${where} must be an object`);
            if ('updates' in addon) {
                if (!Array.isArray(addon.updates)) throw new Error(`${where}.updates must be an array`);
                addon.updates.forEach((entry, i) => _assertEntryShape(entry, `${where}.updates[${i}]`));
            }
        }
    }
    return structuredClone(data);
}

/**
 * The add-on's update entries, newest first (deep copies).
 *
 * @param {string|object|null|undefined} manifestJson
 * @param {string} addonId
 * @returns {object[]}
 */
export function getUpdateEntries(manifestJson, addonId) {
    const manifest = parseUpdateManifest(manifestJson, addonId);
    return _newestFirst(manifest.addons?.[addonId]?.updates ?? []);
}

/**
 * Serialize an update manifest the way update.json has always been written
 * (2-space JSON, no trailing newline).
 *
 * @param {object} manifest
 * @returns {string}
 */
export function serializeUpdateManifest(manifest) {
    return JSON.stringify(manifest, null, 2);
}

/**
 * File name of the released XPI (also the GitHub release asset name).
 *
 * @param {string} version
 * @returns {string}
 */
export function xpiFileName(version) {
    return `zotero-watch-folder-${version}.xpi`;
}

/**
 * Build the update.json entry for a freshly packaged XPI.
 *
 * @param {object} p
 * @param {string} p.version - add-on version (manifest.json)
 * @param {string} p.hash - lowercase hex SHA-256 of the XPI
 * @param {string} p.githubUser
 * @param {string} p.githubRepo
 * @param {string} p.minVersion - strict_min_version
 * @param {string} p.maxVersion - strict_max_version (required: omitted = '*')
 * @returns {object}
 */
export function buildUpdateEntry({ version, hash, githubUser, githubRepo, minVersion, maxVersion }) {
    if (typeof version !== 'string' || !version) throw new Error('buildUpdateEntry: version is required');
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
        throw new Error('buildUpdateEntry: hash must be a lowercase hex SHA-256 (64 chars)');
    }
    if (!githubUser || !githubRepo) throw new Error('buildUpdateEntry: githubUser and githubRepo are required');
    if (!minVersion) throw new Error('buildUpdateEntry: minVersion is required');
    if (!maxVersion) {
        throw new Error('buildUpdateEntry: maxVersion is required (an entry without strict_max_version means "*")');
    }
    return {
        version,
        update_link: `https://github.com/${githubUser}/${githubRepo}/releases/download/v${version}/${xpiFileName(version)}`,
        update_hash: `sha256:${hash}`,
        applications: {
            zotero: {
                strict_min_version: minVersion,
                strict_max_version: maxVersion,
            },
        },
    };
}

/**
 * Insert or replace the entry for `newEntry.version` (compared like Zotero
 * does, so '3.1' replaces '3.1.0'). Every OTHER entry — other versions, other
 * add-ons, unknown keys — is kept verbatim, hashes included. The add-on's
 * entries are returned newest first.
 *
 * @param {string|object|null|undefined} existing - current update.json (text or
 *   parsed), or null/undefined when there is none yet
 * @param {string} addonId
 * @param {object} newEntry - e.g. from buildUpdateEntry()
 * @returns {object} the merged manifest (a new object)
 * @throws {Error} if `existing` is malformed (it is never silently discarded)
 *   or `newEntry` has an invalid shape
 */
export function mergeUpdateManifest(existing, addonId, newEntry) {
    _assertEntryShape(newEntry, 'new update.json entry');
    const manifest = parseUpdateManifest(existing, addonId);
    if (!manifest.addons) manifest.addons = {};
    if (!manifest.addons[addonId]) manifest.addons[addonId] = {};
    const addon = manifest.addons[addonId];
    const others = (addon.updates ?? []).filter((e) => compareVersions(e.version, newEntry.version) !== 0);
    addon.updates = _newestFirst([...others, structuredClone(newEntry)]);
    return manifest;
}

/**
 * Decide how `npm run package` records a freshly zipped XPI in update.json.
 * A published version is immutable: its entry's update_hash must keep matching
 * the asset users download (anything else → ERROR_INCORRECT_HASH), so
 *   - no entry for this version  → 'add' (merged manifest, others verbatim);
 *   - entries with the SAME hash → 'keep': update.json stays as it is.
 *     package.mjs zips deterministically, so an unchanged tree re-packages to
 *     the same bytes. A published entry's range changes via compat, never by
 *     re-packaging, so `differences` only REPORTS fields this build would have
 *     written differently (e.g. a cap lowered with compat --versions);
 *   - an entry with ANOTHER hash → throws (code 'HASH_CHANGED') unless
 *     `replace` (only for a version that was never published or pushed),
 *     then 'replace'.
 *
 * @param {string|object|null|undefined} existing - current update.json
 * @param {string} addonId
 * @param {object} newEntry - from buildUpdateEntry()
 * @param {object} [opts]
 * @param {boolean} [opts.replace=false]
 * @returns {{action: 'add'|'keep'|'replace', manifest: object, previous: object|null,
 *   differences: {field: string, kept: string|null, built: string|null}[]}}
 *   `manifest` is what update.json must contain afterwards (for 'keep': the
 *   existing manifest, unchanged).
 * @throws {Error} on a malformed `existing` / `newEntry`, or the hash conflict
 */
export function planPackageUpdate(existing, addonId, newEntry, { replace = false } = {}) {
    _assertEntryShape(newEntry, 'new update.json entry');
    const manifest = parseUpdateManifest(existing, addonId);
    const same = getUpdateEntries(manifest, addonId)
        .filter((e) => compareVersions(e.version, newEntry.version) === 0);
    if (same.length === 0) {
        return { action: 'add', manifest: mergeUpdateManifest(manifest, addonId, newEntry), previous: null, differences: [] };
    }
    const conflict = same.find((e) => e.update_hash !== newEntry.update_hash);
    if (!conflict) {
        return { action: 'keep', manifest, previous: same[0], differences: _entryDifferences(same[0], newEntry) };
    }
    if (!replace) {
        const err = new Error(`update.json already has ${conflict.version} with another hash `
            + `(${conflict.update_hash ?? 'none'}); this build is ${newEntry.update_hash}`);
        err.code = 'HASH_CHANGED';
        throw err;
    }
    return { action: 'replace', manifest: mergeUpdateManifest(manifest, addonId, newEntry), previous: conflict, differences: [] };
}

function _entryDifferences(kept, built) {
    const fields = {
        update_link: (e) => e.update_link,
        strict_min_version: (e) => e.applications?.zotero?.strict_min_version,
        strict_max_version: (e) => e.applications?.zotero?.strict_max_version,
    };
    return Object.entries(fields)
        .map(([field, get]) => ({ field, kept: get(kept) ?? null, built: get(built) ?? null }))
        .filter((d) => d.kept !== d.built);
}

/**
 * The ceiling MAX_VERSION_CEILINGS sets for `version`, or null.
 *
 * @param {string} version
 * @returns {string|null}
 */
export function maxVersionCeiling(version) {
    for (const [pinned, ceiling] of Object.entries(MAX_VERSION_CEILINGS)) {
        if (compareVersions(pinned, version) === 0) return ceiling;
    }
    return null;
}

/**
 * Pinned entries (MAX_VERSION_CEILINGS) whose cap is above their ceiling. As in
 * Zotero's parser, a missing strict_max_version means '*' (fail-closed: so does
 * an entry without an applications.zotero block, or with only
 * advisory_max_version).
 *
 * @param {string|object|null|undefined} manifestJson - update.json text or parsed
 * @param {string} addonId
 * @returns {{version: string, max: string|null, ceiling: string}[]} empty = OK
 * @throws {Error} on a malformed update.json
 */
export function checkMaxVersionCeilings(manifestJson, addonId) {
    const problems = [];
    for (const entry of getUpdateEntries(manifestJson, addonId)) {
        const ceiling = maxVersionCeiling(entry.version);
        if (ceiling === null) continue;
        const max = entry.applications?.zotero?.strict_max_version ?? null;
        if (compareVersions(max ?? '*', ceiling) > 0) problems.push({ version: entry.version, max, ceiling });
    }
    return problems;
}

/**
 * Set applications.zotero.strict_max_version on selected entries, touching
 * nothing else (update_link / update_hash / order stay as they are).
 *
 * The default is the LATEST entry only: old releases are not widened unless
 * asked for. A pinned entry (MAX_VERSION_CEILINGS, e.g. 3.1.0 → 9.*) is never
 * raised above its ceiling: 'all' skips it (listed in `pinned`); 'latest' or
 * an explicit list throws (code 'PINNED'). There is deliberately no override —
 * edit MAX_VERSION_CEILINGS in a reviewed commit instead. Lowering or staying
 * within the ceiling is always fine.
 *
 * @param {string|object} manifestJson - update.json text or parsed
 * @param {string} addonId
 * @param {string} maxVersion - must pass validateMaxVersion()
 * @param {object} [opts]
 * @param {'latest'|'all'|string[]} [opts.versions='latest']
 * @param {boolean} [opts.force] - ignored for pinned entries (kept for callers;
 *   compat.mjs's --force only bypasses its far-cap check)
 * @returns {{manifest: object,
 *   changes: {version: string, from: string|null, to: string}[],
 *   pinned: {version: string, from: string|null, ceiling: string}[],
 *   forced: {version: string, from: string|null, ceiling: string}[]}}
 *   `changes` lists every selected entry that was set, including ones already
 *   at maxVersion; `pinned` the entries 'all' left alone; `forced` is always
 *   empty (no override exists; kept for the result shape).
 * @throws {Error} on an invalid maxVersion/selector, a listed version with no
 *   entry, a selected entry without an applications.zotero block, or (code
 *   'PINNED') a pinned entry selected by 'latest' / a list above its ceiling
 */
export function setMaxVersion(manifestJson, addonId, maxVersion, { versions = 'latest', force = false } = {}) {
    const check = validateMaxVersion(maxVersion);
    if (!check.ok) throw new Error(check.error);
    const manifest = parseUpdateManifest(manifestJson, addonId);
    const updates = manifest.addons?.[addonId]?.updates ?? [];

    let selected;
    if (versions === 'all') {
        selected = updates;
    } else if (versions === 'latest') {
        const latest = _newestFirst(updates)[0];
        selected = latest ? updates.filter((e) => compareVersions(e.version, latest.version) === 0) : [];
    } else if (Array.isArray(versions) && versions.length > 0) {
        selected = [];
        for (const wanted of versions) {
            const hits = updates.filter((e) => compareVersions(e.version, wanted) === 0);
            if (hits.length === 0) throw new Error(`update.json has no entry for version ${wanted}`);
            for (const hit of hits) if (!selected.includes(hit)) selected.push(hit);
        }
    } else {
        throw new Error(`setMaxVersion: versions must be 'latest', 'all' or a non-empty list (got ${JSON.stringify(versions)})`);
    }

    // Decide everything first; edit only when no selected entry refuses.
    const plan = [];
    const pinned = [];
    const forced = [];
    for (const entry of selected) {
        const zotero = entry.applications?.zotero;
        if (!_isObject(zotero)) {
            throw new Error(`update.json entry ${entry.version} has no applications.zotero block; edit it by hand`);
        }
        const from = zotero.strict_max_version ?? null;
        const ceiling = maxVersionCeiling(entry.version);
        if (ceiling !== null && compareVersions(maxVersion, ceiling) > 0) {
            if (versions === 'all') {
                pinned.push({ version: entry.version, from, ceiling });
                continue;
            }
            const err = new Error(`update.json entry ${entry.version} is pinned to strict_max_version ${ceiling} at most `
                + `(a known-bad release: MAX_VERSION_CEILINGS in build/updateManifest.mjs); refusing ${maxVersion}`);
            err.code = 'PINNED';
            throw err;
        }
        plan.push({ zotero, change: { version: entry.version, from, to: maxVersion } });
    }
    for (const { zotero } of plan) zotero.strict_max_version = maxVersion;
    return { manifest, changes: plan.map((p) => p.change), pinned, forced };
}

/**
 * Accept only a per-major or per-minor cap: 'N.*' or 'N.N.*' (N = digits).
 * Rejects '*', '', a bare number ('10'), an implausible major (1000 or more —
 * a typo; 2147483647 even compares equal to '*'), and anything else. A cap
 * that is merely too FAR ('99.*') is refused by compat.mjs, which knows the
 * current cap — see MAX_VERSION_POLICY_NOTE.
 *
 * @param {unknown} value
 * @returns {{ok: true, value: string} | {ok: false, error: string}}
 */
export function validateMaxVersion(value) {
    if (typeof value !== 'string' || value === '') {
        return { ok: false, error: 'strict_max_version is empty; it is mandatory (e.g. 10.*)' };
    }
    if (value === '*') {
        return { ok: false, error: "strict_max_version '*' declares every future Zotero; Zotero disables such plugins" };
    }
    const m = /^(\d+)(?:\.(\d+))?\.\*$/.exec(value);
    if (!m) {
        return { ok: false, error: `strict_max_version '${value}' must look like N.* or N.N.* (e.g. 10.* or 10.0.*)` };
    }
    if (Number(m[1]) > MAX_PLAUSIBLE_MAJOR) {
        return {
            ok: false,
            error: `strict_max_version '${value}': major ${m[1]} is not a plausible Zotero version (at most ${MAX_PLAUSIBLE_MAJOR}; `
                + "Zotero's comparator reads 2147483647 as '*' and anything larger as 0)",
        };
    }
    if (m[2] !== undefined && Number(m[2]) > INT32_MAX) {
        // Zotero's comparator reads an out-of-range number as 0.
        return { ok: false, error: `strict_max_version '${value}': number out of range` };
    }
    return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Stale-bundle guard
// ---------------------------------------------------------------------------

function _escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Check that the esbuild bundle was built from THIS fork's source: it must
 * register the preference pane as `pluginID: "<addonId>"` (content/index.mjs)
 * and must not contain any foreign add-on id. A bundle left in dist/ by an
 * upstream-contribution branch registers the pane under the upstream id, and
 * Zotero 10 then fails the registration (no settings pane at all).
 *
 * If runtime code ever needs to NAME the upstream id (e.g. a co-install
 * guard), narrow the foreign-id check to the pluginID form.
 *
 * @param {string} bundleText - dist/content/scripts/watchFolder.js
 * @param {object} [opts]
 * @param {string} [opts.addonId=ADDON_ID]
 * @param {string[]} [opts.foreignIds=[UPSTREAM_ADDON_ID]]
 * @returns {string[]} problems; empty = OK
 */
export function checkBundleIdentity(bundleText, { addonId = ADDON_ID, foreignIds = [UPSTREAM_ADDON_ID] } = {}) {
    if (typeof bundleText !== 'string' || bundleText.length === 0) return ['the bundle is empty'];
    const problems = [];
    const ownPluginID = new RegExp(`pluginID\\s*:\\s*(["'\`])${_escapeRegExp(addonId)}\\1`);
    if (!ownPluginID.test(bundleText)) {
        problems.push(`the bundle does not register its preference pane as pluginID: "${addonId}" (content/index.mjs); it is stale or from another branch`);
    }
    for (const id of foreignIds) {
        if (bundleText.includes(id)) {
            problems.push(`the bundle contains the add-on id "${id}"; it was built from an upstream-contribution branch`);
        }
    }
    return problems;
}
