/**
 * Build Chrome and Firefox zips. Pure Node: fs, zlib deflate, crypto sha256.
 * manifest.json sits at the zip root. Paths use forward slashes.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { assembleFirefox } from './assemble-firefox.mjs';
import { makeIcons } from './make-icons.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const ZIP_TIME = dosTime(new Date(Date.UTC(2026, 0, 1)));
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BANNED_PART = /^(tests?|fixtures?)$/i;

function dosTime(date) {
  const time = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const day = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  return { time, day };
}

export function checkZipName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) {
    throw new Error(`BAD_ZIP_PATH ${name}`);
  }
}

export function assertPackEntries(entries) {
  if (!entries.some(entry => entry.name === 'manifest.json')) throw new Error('MANIFEST_NOT_AT_ROOT');
  for (const entry of entries) {
    checkZipName(entry.name);
    for (const part of entry.name.split('/')) {
      if (BANNED_PART.test(part) || /fixture/i.test(part) || /\.test\./i.test(part)) {
        throw new Error(`PACKAGED_TEST_OR_FIXTURE ${entry.name}`);
      }
    }
  }
}

function assertIcons(entries) {
  for (const size of [16, 32, 48, 128]) {
    const name = `icons/icon-${size}.png`;
    const entry = entries.find(item => item.name === name);
    if (!entry || entry.data.length < 8 || !entry.data.subarray(0, 8).equals(PNG_SIG)) {
      throw new Error(`MISSING_ICON ${name}`);
    }
  }
}

export function listZipEntries(root) {
  const out = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join('/');
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push({ name: rel, data: readFileSync(abs) });
    }
  }
  walk(root);
  out.sort((a, b) => {
    if (a.name === 'manifest.json') return -1;
    if (b.name === 'manifest.json') return 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return out;
}

export function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    checkZipName(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    if (data.length > 0xffffffff) throw new Error('ZIP_TOO_LARGE');
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(data);
    const sum = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(ZIP_TIME.time, 10);
    local.writeUInt16LE(ZIP_TIME.day, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localRecord = Buffer.concat([local, nameBuf, compressed]);
    locals.push(localRecord);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(ZIP_TIME.time, 12);
    central.writeUInt16LE(ZIP_TIME.day, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localRecord.length;
  }
  if (entries.length > 0xffff) throw new Error('ZIP_TOO_MANY');
  const centralBuf = centrals.length ? Buffer.concat(centrals) : Buffer.alloc(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

export function zipDirectory(root) {
  const entries = listZipEntries(root);
  assertPackEntries(entries);
  return buildZip(entries);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function verifyManifests(root) {
  const pkg = readJson(join(root, 'package.json'));
  const chrome = readJson(join(root, 'extension', 'manifest.json'));
  const firefox = readJson(join(root, 'extension-firefox', 'manifest.json'));
  if (chrome.version !== pkg.version || firefox.version !== pkg.version) {
    throw new Error(`VERSION_MISMATCH chrome=${chrome.version} firefox=${firefox.version} package=${pkg.version}`);
  }
  if (chrome.name !== firefox.name) throw new Error('NAME_MISMATCH');
  for (const [label, manifest] of [['chrome', chrome], ['firefox', firefox]]) {
    const text = JSON.stringify(manifest);
    const perms = [...(manifest.permissions || []), ...(manifest.optional_permissions || [])];
    if (text.includes('debugger') || perms.includes('debugger')) throw new Error(`DEBUGGER_PERMISSION ${label}`);
  }
  return pkg;
}

export function packageAll(root = repoRoot) {
  const chromeDir = join(root, 'extension');
  const firefoxDir = join(root, 'extension-firefox');
  makeIcons(join(chromeDir, 'icons'));
  assembleFirefox({ source: chromeDir, dest: firefoxDir });
  const pkg = verifyManifests(root);
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  for (const label of ['chrome', 'firefox']) {
    const dir = label === 'chrome' ? chromeDir : firefoxDir;
    const entries = listZipEntries(dir);
    assertPackEntries(entries);
    assertIcons(entries);
    const zip = buildZip(entries);
    const fileName = `pilot-for-hermes-${label}-${pkg.version}.zip`;
    writeFileSync(join(dist, fileName), zip);
    const sha256 = createHash('sha256').update(zip).digest('hex');
    console.log(`dist/${fileName} ${zip.length} sha256=${sha256}`);
  }
}

function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try { return import.meta.url === pathToFileURL(arg).href; } catch { return false; }
}

if (isDirectRun()) packageAll(repoRoot);
