import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { LocalBridge } from '../src/bridge.mjs';
import { zipDirectory } from '../scripts/package.mjs';

function read(rel) {
  return readFileSync(new URL(rel, import.meta.url), 'utf8');
}

function findEocd(buf) {
  const start = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= start; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function parseZip(buf) {
  const eocd = findEocd(buf);
  assert.ok(eocd >= 0);
  const commentLen = buf.readUInt16LE(eocd + 20);
  assert.equal(eocd + 22 + commentLen, buf.length);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  assert.equal(cdOff + cdSize, eocd);
  assert.equal(buf.readUInt32LE(cdOff), 0x02014b50);
  const out = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert.equal(name.includes('\\'), false);
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50);
    const localNameLen = buf.readUInt16LE(localOff + 26);
    const localExtra = buf.readUInt16LE(localOff + 28);
    const localName = buf.subarray(localOff + 30, localOff + 30 + localNameLen).toString('utf8');
    assert.equal(localName, name);
    assert.equal(method, 8);
    const dataOff = localOff + 30 + localNameLen + localExtra;
    const data = inflateRawSync(buf.subarray(dataOff, dataOff + compSize));
    assert.equal(data.length, uncompSize);
    const got = crc32(data) >>> 0;
    out.push({ name, data, crcOk: got === crc });
    p += 46 + nameLen + extraLen + comment;
  }
  assert.equal(p, cdOff + cdSize);
  return out;
}

test('zip writer round-trips central directory, crc, and manifest at root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-zip-'));
  try {
    const manifest = '{"manifest_version":3,"name":"Pilot for Hermes","version":"0.9.0"}\n';
    writeFileSync(join(dir, 'manifest.json'), manifest);
    mkdirSync(join(dir, 'nested'));
    const note = Buffer.from([9, 8, 7, 6, 5, 4]);
    writeFileSync(join(dir, 'nested', 'note.txt'), note);
    const parsed = parseZip(zipDirectory(dir));
    assert.equal(parsed.length, 2);
    const man = parsed.find(entry => entry.name === 'manifest.json');
    assert.ok(man);
    assert.equal(man.name.includes('/'), false);
    assert.equal(man.crcOk, true);
    assert.equal(man.data.toString('utf8'), manifest);
    const nested = parsed.find(entry => entry.name === 'nested/note.txt');
    assert.ok(nested);
    assert.equal(nested.crcOk, true);
    assert.equal(Buffer.compare(nested.data, note), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chrome and firefox manifests share version and name', () => {
  assert.equal(typeof LocalBridge, 'function');
  const pkg = JSON.parse(read('../package.json'));
  const chrome = JSON.parse(read('../extension/manifest.json'));
  const firefox = JSON.parse(read('../extension-firefox/manifest.json'));
  assert.equal(chrome.version, firefox.version);
  assert.equal(chrome.name, firefox.name);
  assert.equal(chrome.version, pkg.version);
  assert.equal(pkg.version, '0.9.0');
  assert.equal(chrome.name, 'Pilot for Hermes');
  assert.equal(pkg.name, 'hermes-pilot');
  assert.equal(pkg.private, true);
  assert.deepEqual(firefox.icons, chrome.icons);
  assert.deepEqual(firefox.action.default_icon, chrome.action.default_icon);
  assert.equal(JSON.stringify(chrome).includes('debugger'), false);
  assert.equal(JSON.stringify(firefox).includes('debugger'), false);
});
