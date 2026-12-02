// Opening a .zip of photos (lib/photoZip).
//
// A host picked "No1-2_Dialknowe_Individual_Pictures-2.zip" at the photos step
// on 14 Nov 2026 and was told only "couldn't be read. Try a different one." The
// reader now opens the archive and hands back the images inside. These build a
// real zip in memory — one stored entry, one DEFLATE entry, a non-image, and a
// macOS resource fork — and drive the actual parse + DecompressionStream path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { installAliases } from './helpers/stub';

installAliases();

const { isZipFile, extractImagesFromBytes } = require('@/lib/photoZip');

type Entry = { name: string; data: Buffer; method: 0 | 8 };

// A minimal but real zip: local headers + data, then the central directory,
// then the end-of-central-directory record. CRCs are left 0 — the reader does
// not check them (each image is validated downstream instead).
function buildZip(entries: Entry[]): Uint8Array {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    const offsets: number[] = [];
    let pos = 0;

    for (const e of entries) {
        const name = Buffer.from(e.name, 'utf8');
        const comp = e.method === 0 ? e.data : zlib.deflateRawSync(e.data);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0, 6);
        lh.writeUInt16LE(e.method, 8);
        lh.writeUInt32LE(0, 14); // crc
        lh.writeUInt32LE(comp.length, 18);
        lh.writeUInt32LE(e.data.length, 22);
        lh.writeUInt16LE(name.length, 26);
        lh.writeUInt16LE(0, 28);
        offsets.push(pos);
        const record = Buffer.concat([lh, name, comp]);
        locals.push(record);
        pos += record.length;
    }

    entries.forEach((e, i) => {
        const name = Buffer.from(e.name, 'utf8');
        const comp = e.method === 0 ? e.data : zlib.deflateRawSync(e.data);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(e.method, 10);
        ch.writeUInt32LE(0, 16); // crc
        ch.writeUInt32LE(comp.length, 20);
        ch.writeUInt32LE(e.data.length, 24);
        ch.writeUInt16LE(name.length, 28);
        ch.writeUInt32LE(offsets[i], 42);
        centrals.push(Buffer.concat([ch, name]));
    });

    const central = Buffer.concat(centrals);
    const localAll = Buffer.concat(locals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(central.length, 12);
    eocd.writeUInt32LE(localAll.length, 16);

    return new Uint8Array(Buffer.concat([localAll, central, eocd]));
}

test('isZipFile spots a zip by type or by name', () => {
    assert.equal(isZipFile({ type: 'application/zip', name: 'x' }), true);
    assert.equal(isZipFile({ type: 'application/x-zip-compressed', name: 'x' }), true);
    assert.equal(isZipFile({ type: '', name: 'Photos.ZIP' }), true, 'blank type, falls back to the name');
    assert.equal(isZipFile({ type: 'image/jpeg', name: 'a.jpg' }), false);
    assert.equal(isZipFile({ type: '', name: 'a.jpg' }), false);
});

test('a zip of photos is opened into its images, stored and deflated alike', async () => {
    const stored = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const deflated = Buffer.from('a longer run of bytes that actually compresses '.repeat(4), 'utf8');

    const zip = buildZip([
        { name: 'photo1.png', data: stored, method: 0 },
        { name: 'holiday/photo2.jpg', data: deflated, method: 8 },
        { name: 'notes.txt', data: Buffer.from('not an image'), method: 0 },
        { name: '__MACOSX/photo1.png', data: Buffer.from([0]), method: 0 },
    ]);

    const { files, skipped, problem } = await extractImagesFromBytes(zip);

    assert.equal(problem, null);
    assert.equal(files.length, 2, 'the two images, not the text file or the resource fork');
    assert.deepEqual(files.map((f: File) => f.name), ['photo1.png', 'photo2.jpg'], 'base names, nested path dropped');
    assert.equal(files[0].type, 'image/png');
    assert.equal(files[1].type, 'image/jpeg');
    assert.equal(skipped, 1, 'notes.txt is the one skipped; __MACOSX is passed over silently');

    // The bytes survive the round trip — the stored one unchanged, the deflated
    // one decompressed back to exactly what went in.
    assert.deepEqual(Buffer.from(await files[0].arrayBuffer()), stored);
    assert.deepEqual(Buffer.from(await files[1].arrayBuffer()), deflated);
});

test('a zip with no photos in it says so', async () => {
    const zip = buildZip([{ name: 'readme.txt', data: Buffer.from('hi'), method: 0 }]);
    const { files, problem } = await extractImagesFromBytes(zip);
    assert.equal(files.length, 0);
    assert.equal(problem, 'no-images');
});

test('bytes that are not a zip are reported, not thrown', async () => {
    const { files, problem } = await extractImagesFromBytes(new Uint8Array([1, 2, 3, 4, 5]));
    assert.equal(files.length, 0);
    assert.equal(problem, 'not-a-zip');
});
