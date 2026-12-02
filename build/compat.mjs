/**
 * Zotero Watch Folder - Compatibility tool (strict_max_version)
 *
 *   npm run compat -- '<max>' [--all | --versions=a,b] [--force]
 *
 * Sets applications.zotero.strict_max_version to <max> ('N.*' or 'N.N.*').
 * update_link / update_hash are never touched, so an already-published XPI
 * becomes installable on the new major WITHOUT re-zipping it (re-zipping
 * changes its hash).
 *   (no flag)       root manifest.json (the next build) + the root update.json
 *                   entry for manifest.json's version, only if that entry is
 *                   the newest one. Otherwise update.json is left alone: its
 *                   newest entry is an OLDER release, which may have known bugs.
 *   --all           manifest.json + every update.json entry, except known-bad
 *                   releases pinned by MAX_VERSION_CEILINGS (3.1.0: never above
 *                   9.*), which are skipped and reported.
 *   --versions=a,b  only those update.json entries (manifest.json untouched).
 *   --force         allow a cap more than one major above the current one.
 *                   It never lifts a pinned release's ceiling: that changes
 *                   only by editing MAX_VERSION_CEILINGS in a reviewed commit.
 *
 * Every check runs BEFORE anything is written: a refusal leaves manifest.json
 * and update.json untouched. compat edits manifest.json, so for a version that
 * is not packaged yet run it BEFORE `npm run build` (or re-run build → bundle →
 * package after it).
 *
 * Quote <max> in zsh/bash: an unquoted 11.* is a glob.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    ADDON_ID,
    MAX_VERSION_POLICY_NOTE,
    checkMaxVersionCeilings,
    compareVersions,
    getUpdateEntries,
    maxVersionCeiling,
    serializeUpdateManifest,
    setMaxVersion,
    validateMaxVersion,
} from './updateManifest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
const UPDATE_PATH = path.join(ROOT_DIR, 'update.json');

const USAGE = `Usage: npm run compat -- '<max>' [--all | --versions=a,b] [--force]

  <max>           new strict_max_version, N.* or N.N.* (e.g. '11.*'); quote it
  (no flag)       manifest.json + the update.json entry for manifest.json's
                  version (only if it is the newest entry)
  --all           manifest.json + every update.json entry (old releases too),
                  except pinned known-bad releases (MAX_VERSION_CEILINGS)
  --versions=a,b  only these update.json entries (manifest.json untouched)
  --force         allow a cap more than one major above the current one
                  (never lifts a pinned release's ceiling)

Run it BEFORE npm run build for a version that is not packaged yet (it edits
manifest.json), or re-run npm run build && npm run bundle && npm run package.`;

class UsageError extends Error {}

/**
 * Parse the CLI arguments.
 *
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {{help: true} | {max: string, versions: 'latest'|'all'|string[], force: boolean}}
 */
function parseArgs(argv) {
    let max = null;
    let versions = 'latest';
    let force = false;
    for (const arg of argv) {
        if (arg === '-h' || arg === '--help') return { help: true };
        if (arg === '--force') {
            force = true;
        } else if (arg === '--all') {
            if (versions !== 'latest') throw new UsageError('use only one of --all / --versions');
            versions = 'all';
        } else if (arg.startsWith('--versions=')) {
            if (versions !== 'latest') throw new UsageError('use only one of --all / --versions');
            versions = arg.slice('--versions='.length).split(',').map((v) => v.trim()).filter(Boolean);
            if (versions.length === 0) throw new UsageError('--versions needs at least one version');
        } else if (arg.startsWith('-')) {
            throw new UsageError(`unknown option ${arg}`);
        } else if (max !== null) {
            throw new UsageError(`unexpected extra argument ${arg}`);
        } else {
            max = arg;
        }
    }
    if (max === null) throw new UsageError('missing <max>');
    return { max, versions, force };
}

async function readTextIfExists(filePath) {
    try {
        return await fs.readFile(filePath, 'utf-8');
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }
}

function majorOf(version) {
    const n = parseInt(version ?? '', 10);
    return Number.isNaN(n) ? null : n;
}

/**
 * Print a refusal and exit 1. Only called before anything has been written.
 */
function refuse(lines) {
    for (const line of lines) console.error(line);
    console.error('Nothing was written.');
    process.exit(1);
}

async function main() {
    let args;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (err) {
        if (!(err instanceof UsageError)) throw err;
        console.error(`Error: ${err.message}\n\n${USAGE}`);
        process.exit(1);
    }
    if (args.help) {
        console.log(USAGE);
        return;
    }
    const { max, versions, force } = args;

    const check = validateMaxVersion(max);
    if (!check.ok) {
        console.error(`Error: ${check.error}\n\n${MAX_VERSION_POLICY_NOTE}`);
        process.exit(1);
    }

    // manifest.json (required) — refuse to run on a branch with another add-on id.
    const manifestText = await fs.readFile(MANIFEST_PATH, 'utf-8');
    const manifest = JSON.parse(manifestText);
    const zotero = manifest.applications?.zotero;
    if (!zotero || zotero.id !== ADDON_ID) {
        throw new Error(`manifest.json applications.zotero.id is ${JSON.stringify(zotero?.id)}, expected ${ADDON_ID} (wrong branch?)`);
    }
    const minVersion = zotero.strict_min_version || '6.999';
    if (compareVersions(max, minVersion) < 0) {
        throw new Error(`${max} is below strict_min_version ${minVersion}; no Zotero version would be compatible`);
    }
    const oldManifestMax = zotero.strict_max_version ?? null;

    // update.json (optional). Parsed up front so a malformed file always fails.
    const updateText = await readTextIfExists(UPDATE_PATH);
    if (updateText === null && Array.isArray(versions)) {
        throw new Error('update.json not found, so --versions has nothing to select');
    }
    const entries = updateText === null ? [] : getUpdateEntries(updateText, ADDON_ID);
    const newest = entries[0]?.version;
    const newestMax = entries[0]?.applications?.zotero?.strict_max_version ?? null;
    // Default mode only edits the entry for THIS tree's version. When the
    // newest entry is another (older, e.g. not-yet-packaged current) version,
    // touch nothing there: widening an old release must be explicit.
    const skipUpdateReason = versions === 'latest' && newest !== undefined
        && compareVersions(newest, manifest.version) !== 0
        ? `its newest entry is ${newest}, not manifest.json's ${manifest.version}`
        : null;

    // ---- Checks. Nothing has been written yet; every refusal exits here. ----

    // Far cap: a typo ('111.*' for '11.*') must not reach update.json. Compare
    // with the highest cap in play: manifest.json's and the newest entry's.
    const currentCaps = [`manifest.json ${oldManifestMax ?? '(none)'}`];
    if (newest !== undefined) currentCaps.push(`newest update.json entry ${newest} ${newestMax ?? '(none)'}`);
    const knownMajors = [majorOf(oldManifestMax), majorOf(newestMax)].filter((n) => n !== null);
    const baseMajor = knownMajors.length > 0 ? Math.max(...knownMajors) : null;
    const farCap = baseMajor === null || majorOf(max) > baseMajor + 1;
    if (farCap && !force) {
        refuse([
            baseMajor === null
                ? `Error: can't tell how far ${max} is from the current cap (${currentCaps.join(', ')}).`
                : `Error: ${max} is more than one major above the current cap (${currentCaps.join(', ')}).`,
            `A mistyped cap (e.g. '111.*' for '11.*') can get the plugin disabled. If ${max} is intended and`,
            "you tested on that Zotero's beta, re-run with --force.",
            '',
            MAX_VERSION_POLICY_NOTE,
            '',
        ]);
    }

    // Pinned known-bad releases (MAX_VERSION_CEILINGS): 'all' skips them; any
    // other selection that would raise one is refused — --force can't lift it.
    let newUpdate = null;
    let changes = [];
    let pinned = [];
        if (updateText !== null && !skipUpdateReason) {
        try {
            ({ manifest: newUpdate, changes, pinned } = setMaxVersion(updateText, ADDON_ID, max, { versions, force }));
        } catch (err) {
            if (err.code !== 'PINNED') throw err;
            refuse([
                `Error: ${err.message}.`,
                'Widening a known-bad release re-enables its installed copies on newer Zotero versions.',
                'There is no command-line override (not even --force): a ceiling changes only by editing',
                'MAX_VERSION_CEILINGS in build/updateManifest.mjs in a reviewed commit.',
            ]);
        }
    }
    const updateChanged = changes.some((c) => c.from !== max);

    // The update.json about to be written must respect every ceiling — this
    // also catches a hand edit of an entry that was not selected. No exemptions.
    if (updateChanged) {
        const violations = checkMaxVersionCeilings(newUpdate, ADDON_ID);
        if (violations.length > 0) {
            refuse([
                'Error: update.json declares a known-bad release compatible beyond its ceiling',
                '(MAX_VERSION_CEILINGS in build/updateManifest.mjs):',
                ...violations.map((v) => `  - ${v.version}: strict_max_version ${v.max ?? '(none, i.e. *)'} is above ${v.ceiling};`
                    + ` lower it first: npm run compat -- '${v.ceiling}' --versions=${v.version}`),
            ]);
        }
    }

    // ---- Writes. ----
    const touchesManifest = !Array.isArray(versions);
    const manifestChanged = touchesManifest && oldManifestMax !== max;

    if (manifestChanged) {
        zotero.strict_max_version = max;
        const trailing = manifestText.endsWith('\n') ? '\n' : '';
        await fs.writeFile(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + trailing);
    }
    if (updateChanged) {
        await fs.writeFile(UPDATE_PATH, serializeUpdateManifest(newUpdate));
    }

    // Summary.
    console.log(`strict_max_version → ${max}`);
    if (manifestChanged) {
        console.log(`  manifest.json (v${manifest.version}): ${oldManifestMax} → ${max}`);
    } else if (touchesManifest) {
        console.log(`  manifest.json (v${manifest.version}): already ${max}`);
    } else {
        console.log(`  manifest.json (v${manifest.version}): left at ${oldManifestMax} (--versions edits update.json only)`);
    }
    if (updateText === null) {
        console.log('  update.json: not found (npm run package creates it)');
    } else if (entries.length === 0) {
        console.log(`  update.json: no entries for ${ADDON_ID}`);
    } else {
        console.log(`  update.json${skipUpdateReason ? ` left alone: ${skipUpdateReason}` : ' (update_link/update_hash untouched)'}:`);
        for (const entry of entries) {
            const change = changes.find((c) => c.version === entry.version);
            const skipped = pinned.find((p) => p.version === entry.version);
            const current = entry.applications?.zotero?.strict_max_version ?? '(none)';
            if (skipped) console.log(`    ${entry.version}: ${current} (pinned, never above ${skipped.ceiling}: skipped)`);
            else if (!change) console.log(`    ${entry.version}: ${current} (not selected)`);
            else if (change.from === max) console.log(`    ${entry.version}: already ${max}`);
            else console.log(`    ${entry.version}: ${change.from ?? '(none)'} → ${max}`);
        }
        if (skipUpdateReason) {
            if (compareVersions(manifest.version, newest) > 0) {
                // compat edits manifest.json; a dist/ built earlier is now stale.
                console.log(`  npm run build && npm run bundle && npm run package adds ${manifest.version} with ${max}.`);
            }
            const newestCeiling = maxVersionCeiling(newest);
            if (newestCeiling !== null) {
                console.log(`  ${newest} is a pinned known-bad release (never above ${newestCeiling}); it is not widened.`);
            } else {
                console.log(`  To widen ${newest} anyway (only if it was tested on this major):`);
                console.log(`    npm run compat -- '${max}' --versions=${newest}`);
            }
        }
    }
    if (!manifestChanged && !updateChanged) console.log('Nothing to change.');
    console.log();

    // Warnings.
    const manifestLowered = manifestChanged && oldManifestMax !== null && compareVersions(max, oldManifestMax) < 0;
    const loweredEntries = changes
        .filter((c) => c.from && c.from !== max && compareVersions(max, c.from) < 0)
        .map((c) => c.version);
    if (manifestLowered || loweredEntries.length > 0) {
        console.log(`NOTE: lowered the cap for ${[...(manifestLowered ? ['manifest.json'] : []), ...loweredEntries].join(', ')}.`);
        if (loweredEntries.length > 0) {
            console.log("Lowering never narrows an installed copy, and does not block a fresh install that the XPI's own");
            console.log('manifest already allows: it only stops this version being offered as an update on the excluded');
            console.log('Zotero versions (and undoes an earlier widening).');
        }
        if (manifestLowered) console.log("manifest.json's lower cap only applies to XPIs built from now on.");
        if (Array.isArray(versions)) console.log('--versions leaves manifest.json alone.');
        console.log('To pull a bad release, ship a higher version.');
        console.log();
    }
    if (farCap) {
        console.log(baseMajor === null
            ? `WARNING: --force: no current cap was known to compare ${max} with.`
            : `WARNING: --force: ${max} is more than one major above the current cap (${currentCaps.join(', ')}).`);
        console.log();
    }
    const widenedOld = changes.filter((c) => c.from !== max && compareVersions(c.version, manifest.version) !== 0);
    if (versions === 'all' && widenedOld.length > 0) {
        console.log(`WARNING: --all also changed OLD releases (${widenedOld.map((c) => c.version).join(', ')}). Only keep that if`);
        console.log('every one of them was tested on this Zotero major.');
        console.log();
    }
    if (pinned.length > 0) {
        console.log(`Skipped pinned known-bad release(s) ${pinned.map((p) => `${p.version} (never above ${p.ceiling})`).join(', ')}`);
        console.log('(MAX_VERSION_CEILINGS in build/updateManifest.mjs).');
        console.log();
    }
    // update.json was not rewritten, but it may already break a ceiling (hand
    // edit, or an earlier --force): say so — npm run package refuses it.
    if (!updateChanged && updateText !== null) {
        const existing = checkMaxVersionCeilings(updateText, ADDON_ID);
        for (const v of existing) {
            console.log(`WARNING: update.json entry ${v.version} is at ${v.max ?? '(none, i.e. *)'}, above its ceiling ${v.ceiling} (known-bad`);
            console.log(`  release); npm run package refuses until it is lowered: npm run compat -- '${v.ceiling}' --versions=${v.version}`);
        }
        if (existing.length > 0) console.log();
    }
    console.log(MAX_VERSION_POLICY_NOTE);
    console.log();
    console.log('Reminder:');
    console.log("  1. Test on the new major's beta BEFORE pushing (beta/dev builds ignore strict_max_version,");
    console.log('     so the published XPI runs there as is).');
    console.log('  2. Then commit, and push update.json to main (raw.githubusercontent.com may cache it ~5 min).');
    console.log('  3. Installed copies re-enable on the next background update check (Plugins → gear →');
    console.log('     "Check for Updates" for immediate). A fresh install of an XPI whose own manifest excludes');
    console.log('     this Zotero succeeds too: Zotero then checks update.json at install time (needs network).');
    console.log('  4. Never re-package a published version (new hash → ERROR_INCORRECT_HASH; npm run package');
    console.log('     refuses it); the new manifest.json cap ships with the next version.');
}

main().catch((err) => {
    console.error(`compat failed: ${err.message}`);
    process.exit(1);
});
