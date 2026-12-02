/**
 * Zotero Watch Folder - Package Script
 *
 *   npm run package [-- --replace]
 *
 * Zips dist/ into the XPI, calculates its SHA256 hash, and merges this
 * version's entry into update.json (every other version's entry is kept
 * verbatim; see build/updateManifest.mjs). The zip is deterministic (fixed
 * entry dates), so an unchanged tree re-packages to the same bytes and hash.
 *
 * Fail-closed: nothing is written (no XPI, no update.json) when dist/ is stale
 * or foreign, strict_max_version is missing or invalid, update.json is
 * malformed, update.json already has this version with ANOTHER hash (a
 * published version is immutable: bump the version; --replace only for a
 * version that was never published or pushed), or the result would declare a
 * known-bad release (MAX_VERSION_CEILINGS) compatible beyond its ceiling.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import archiver from 'archiver';
import {
    ADDON_ID,
    buildUpdateEntry,
    checkBundleIdentity,
    checkMaxVersionCeilings,
    compareVersions,
    getUpdateEntries,
    parseUpdateManifest,
    planPackageUpdate,
    serializeUpdateManifest,
    validateMaxVersion,
    xpiFileName,
} from './updateManifest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const UPDATE_PATH = path.join(ROOT_DIR, 'update.json');

// Plugin configuration
const GITHUB_USERNAME = process.env.GITHUB_USERNAME || 'ouyangguangqi';
const GITHUB_REPO = process.env.GITHUB_REPO || 'zotero-watch-folder';
const MIN_ZOTERO_VERSION = '6.999';
// Root files build.mjs copies verbatim into dist/ (its FILES_TO_COPY).
const ROOT_FILES = ['manifest.json', 'bootstrap.js', 'prefs.js'];
// Every zip entry gets this timestamp instead of the file's build-time mtime,
// so the XPI's bytes (and update_hash) depend only on dist/'s contents.
// 1980-01-01 is the earliest DOS date; archiver writes it as UTC.
const XPI_ENTRY_DATE_MS = Date.UTC(1980, 0, 1);
const USAGE = 'Usage: npm run package [-- --replace]';

/**
 * Read and parse a JSON file.
 */
async function readJSON(filePath) {
    try {
        const content = await fs.readFile(filePath, 'utf-8');
        return JSON.parse(content);
    } catch (err) {
        throw new Error(`Failed to read ${path.relative(ROOT_DIR, filePath)}: ${err.message}`);
    }
}

/**
 * Read a file, or null if it does not exist.
 */
async function readIfExists(filePath, encoding) {
    try {
        return await fs.readFile(filePath, encoding);
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }
}

/**
 * Stale-dist guard (fail-closed): dist/ must have been built from the current
 * source tree of THIS fork. Catches a hand-edited dist/manifest.json, a dist/
 * left over from an older version, and a bundle built on an
 * upstream-contribution branch (it registers the settings pane under the
 * upstream pluginID, so Zotero 10 shows no settings pane at all).
 * Returns a list of problems (empty = OK).
 */
async function checkDistIsCurrent(distManifest, bundledScript) {
    const problems = [];
    const pkg = await readJSON(path.join(ROOT_DIR, 'package.json'));
    const rootManifest = await readJSON(path.join(ROOT_DIR, 'manifest.json'));

    if (distManifest.version !== pkg.version) {
        problems.push(`dist/manifest.json version ${distManifest.version} != package.json version ${pkg.version}`);
    }
    if (distManifest.version !== rootManifest.version) {
        problems.push(`dist/manifest.json version ${distManifest.version} != manifest.json version ${rootManifest.version}`);
    }
    if (distManifest.applications?.zotero?.id !== ADDON_ID) {
        problems.push(`dist/manifest.json applications.zotero.id is ${JSON.stringify(distManifest.applications?.zotero?.id)}, expected ${ADDON_ID}`);
    }
    for (const file of ROOT_FILES) {
        const src = await readIfExists(path.join(ROOT_DIR, file));
        const built = await readIfExists(path.join(DIST_DIR, file));
        if (src && !built) problems.push(`dist/${file} is missing`);
        else if (built && !(src && src.equals(built))) problems.push(`dist/${file} differs from ${file}`);
    }

    const bundleText = await fs.readFile(bundledScript, 'utf-8');
    for (const problem of checkBundleIdentity(bundleText, { addonId: ADDON_ID })) {
        problems.push(`dist/content/scripts/watchFolder.js: ${problem}`);
    }
    return problems;
}

/**
 * Zip dist/ into an in-memory XPI. Deterministic: every entry is dated
 * XPI_ENTRY_DATE_MS. An archiver warning (e.g. a file vanished mid-zip, which
 * would leave it out of the XPI) fails the build like an error.
 *
 * @returns {Promise<Buffer>}
 */
function createXPI() {
    return new Promise((resolve, reject) => {
        const archive = archiver('zip', {
            zlib: { level: 9 } // Maximum compression
        });
        const chunks = [];
        archive.on('data', (chunk) => chunks.push(chunk));
        archive.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('warning', reject);
        archive.on('error', reject);

        // Add all files from dist/ to the archive. The spread keeps archiver's
        // per-entry fields (incl. its internal resume callback).
        archive.directory(DIST_DIR, false, (entry) => ({ ...entry, date: new Date(XPI_ENTRY_DATE_MS) }));

        archive.finalize().catch(reject);
    });
}

/**
 * Check if dist/ directory exists
 */
async function checkDistDir() {
    try {
        await fs.access(DIST_DIR);
        return true;
    } catch {
        return false;
    }
}

/**
 * Print a refusal and exit 1. Only called before anything has been written.
 */
function refuse(lines) {
    for (const line of lines) console.error(line);
    console.error('Nothing was written.');
    process.exit(1);
}

/**
 * Main package function
 */
async function package_() {
    console.log('='.repeat(50));
    console.log('Zotero Watch Folder - Package Script');
    console.log('='.repeat(50));
    console.log();

    const args = process.argv.slice(2);
    const unknown = args.filter((arg) => arg !== '--replace');
    if (unknown.length > 0) refuse([`Error: unknown argument ${unknown.join(' ')}`, USAGE]);
    const replace = args.includes('--replace');

    // Step 1: Check if dist/ exists
    if (!await checkDistDir()) {
        console.error('Error: dist/ directory not found.');
        console.error('Please run "npm run build" first.');
        process.exit(1);
    }

    // Step 1b: HARD-FAIL if the esbuild bundle is missing. Packaging a dist
    // without it produces an XPI that installs but never starts (the #1
    // bundle-trap footgun). build runs before bundle in the release order, so
    // this guard lives here (at package time the bundle MUST exist), not in
    // build.mjs.
    const bundledScript = path.join(DIST_DIR, 'content', 'scripts', 'watchFolder.js');
    try {
        await fs.access(bundledScript);
    } catch {
        console.error(`Error: bundled script not found at ${bundledScript}.`);
        console.error('Run "npm run bundle" before packaging (release order: build → bundle → package).');
        process.exit(1);
    }

    // Step 2: Read version + compatibility range from the BUILT manifest, and
    // refuse a stale or foreign dist/ before anything is zipped.
    console.log('Reading version from manifest.json...');
    const manifest = await readJSON(path.join(DIST_DIR, 'manifest.json'));
    const version = manifest.version;
    const compat = manifest.applications?.zotero ?? {};

    const problems = await checkDistIsCurrent(manifest, bundledScript);
    if (problems.length > 0) {
        console.error('Error: dist/ is stale or was not built from this source tree:');
        for (const problem of problems) console.error(`  - ${problem}`);
        console.error('Rebuild it, never edit dist/ by hand: npm run build && npm run bundle && npm run package');
        process.exit(1);
    }

    // strict_max_version is MANDATORY: Zotero refuses to install an extension
    // whose manifest lacks applications.zotero.strict_max_version (gecko
    // Extension.sys.mjs: "applications.zotero.strict_max_version not
    // provided"), and an update.json entry without it means "*" (compatible
    // with every future Zotero). The served entry mirrors the built manifest's
    // value. To make an ALREADY-PUBLISHED version compatible with a new Zotero
    // major, do NOT rebuild it (an XPI rebuilt with the new cap has a new hash,
    // so anyone offered it would get ERROR_INCORRECT_HASH; step 4 refuses it):
    // test on the new major's beta, then run `npm run compat -- '<N>.*'`, which
    // edits update.json in place (hash untouched) and manifest.json for the
    // next build.
    const maxCheck = validateMaxVersion(compat.strict_max_version);
    if (!maxCheck.ok) {
        console.error(`Error: manifest.json applications.zotero: ${maxCheck.error}.`);
        console.error('Fix manifest.json (npm run compat), then npm run build && npm run bundle && npm run package.');
        process.exit(1);
    }
    const minVersion = compat.strict_min_version || MIN_ZOTERO_VERSION;
    console.log(`  Version: ${version}`);
    console.log(`  Zotero: ${minVersion} → ${compat.strict_max_version}`);
    console.log();

    // Step 2b: Load the existing update.json BEFORE zipping. A malformed one is
    // never silently replaced (that would drop the published entries).
    let existingUpdate;
    try {
        existingUpdate = parseUpdateManifest(await readIfExists(UPDATE_PATH, 'utf-8'), ADDON_ID);
    } catch (err) {
        console.error(`Error: existing ${err.message}`);
        console.error('Fix update.json (or delete it to start a new one), then re-run.');
        process.exit(1);
    }

    // Step 3: Zip dist/ in memory and hash it. Nothing is written to disk until
    // every check in step 4 has passed.
    console.log('Creating XPI...');
    const xpi = await createXPI();
    const hash = createHash('sha256').update(xpi).digest('hex');
    const xpiPath = path.join(ROOT_DIR, xpiFileName(version));
    console.log(`  Size: ${(xpi.length / 1024).toFixed(2)} KB`);
    console.log(`  Hash: sha256:${hash}`);
    console.log();

    // Step 4: Decide the update.json change; refuse a changed hash for a
    // version update.json already lists, and any ceiling violation.
    const entry = buildUpdateEntry({
        version,
        hash,
        githubUser: GITHUB_USERNAME,
        githubRepo: GITHUB_REPO,
        minVersion,
        maxVersion: compat.strict_max_version,
    });
    let plan;
    try {
        plan = planPackageUpdate(existingUpdate, ADDON_ID, entry, { replace });
    } catch (err) {
        if (err.code !== 'HASH_CHANGED') throw err;
        refuse([
            `Error: ${err.message}.`,
            `A published version is immutable: Zotero only installs v${version} if the downloaded bytes match`,
            "its update_hash (else ERROR_INCORRECT_HASH), and re-uploading would silently change a published",
            'binary. Bump the version (package.json + manifest.json) instead; to change a published entry\'s',
            'Zotero range, use npm run compat (no re-zip).',
            `Only if v${version} was never published or pushed: npm run package -- --replace`,
        ]);
    }
    const violations = checkMaxVersionCeilings(plan.manifest, ADDON_ID);
    if (violations.length > 0) {
        refuse([
            'Error: update.json would declare a known-bad release compatible beyond its ceiling',
            '(MAX_VERSION_CEILINGS in build/updateManifest.mjs):',
            ...violations.map((v) => `  - ${v.version}: strict_max_version ${v.max ?? '(none, i.e. *)'} is above ${v.ceiling};`
                + ` lower it: npm run compat -- '${v.ceiling}' --versions=${v.version}`),
        ]);
    }

    // Step 5: Write the XPI, then update.json (left alone when kept as is).
    await fs.writeFile(xpiPath, xpi);
    console.log(`  ✓ Wrote ${path.basename(xpiPath)}`);
    console.log();
    console.log('Updating update.json...');
    if (plan.action === 'keep') {
        console.log(`  ✓ update.json already has ${version} with this exact hash (unchanged tree): left as is.`);
        for (const d of plan.differences) {
            console.log(`    Kept ${d.field} ${d.kept ?? '(none)'} (this build would write ${d.built ?? '(none)'}).`);
        }
        if (plan.differences.length > 0) {
            console.log('    A published entry changes via npm run compat, never by re-packaging.');
        }
    } else {
        await fs.writeFile(UPDATE_PATH, serializeUpdateManifest(plan.manifest));
        console.log(`  ✓ ${plan.action === 'replace' ? 'Replaced (--replace)' : 'Added'} entry ${version}; other entries kept verbatim:`);
    }
    for (const e of getUpdateEntries(plan.manifest, ADDON_ID)) {
        const max = e.applications?.zotero?.strict_max_version ?? '(none)';
        console.log(`    ${e.version}  max ${max}${compareVersions(e.version, version) === 0 ? '  (this build)' : ''}`);
    }
    if (plan.action === 'replace') {
        console.log();
        console.log(`  ⚠ The replaced ${version} entry had ${plan.previous.update_hash ?? 'no hash'}. That is only safe if`);
        console.log(`    v${version} was never published or pushed; otherwise revert update.json and bump the version.`);
    }
    console.log();

    // Step 6: Summary
    console.log('='.repeat(50));
    console.log('Package complete!');
    console.log('='.repeat(50));
    console.log();
    console.log('Output files:');
    console.log(`  XPI: ${xpiPath}`);
    console.log(`  Update manifest: ${UPDATE_PATH}`);
    console.log();
    console.log('SHA256 Hash:');
    console.log(`  ${hash}`);
    console.log();
    console.log('Next steps:');
    console.log('  1. Set GITHUB_USERNAME/GITHUB_REPO env vars if needed');
    console.log('  2. Run "npm run release:upload" to attach the XPI to release v' + version);
    console.log('  3. Commit update.json and push it to main (Zotero reads it from there)');
}

// Run package
package_().catch((err) => {
    console.error('Package failed:', err);
    process.exit(1);
});
