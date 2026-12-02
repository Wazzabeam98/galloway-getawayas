// Accepting a .zip of photos at the photos step.
//
// A host on 14 Nov 2026 picked "No1-2_Dialknowe_Individual_Pictures-2.zip" when
// adding photos. The archive went through the image reader, failed as not an
// image, and all they were told was "One of those photos couldn't be read. Try
// a different one." People really do keep a property's photos in a zipped
// folder, so rather than turn them away we open the zip here — in the browser,
// the archive is never uploaded — and hand the images inside back to the very
// same pipeline every other photo goes through (shrink, size-check, upload).
//
// DEPENDENCY-FREE ON PURPOSE. The repo holds no zip library, so the ZIP format
// is read directly and DEFLATE is decompressed with the browser's built-in
// DecompressionStream. Anything that cannot be opened safely — an encrypted
// entry, a zip64 archive, an unknown compression method — is skipped rather
// than guessed at, and the caller falls back to telling the host to unzip it
// and add the photos. Every extracted image is still read and validated
// downstream like any other, so a mis-read entry fails there as a bad photo
// would, never as a silently corrupt upload.
//
// Free of the DOM only where it can be: the parsing takes raw bytes so a unit
// test can drive it directly. File/Blob/DecompressionStream are the one browser
// dependency, and Node (18+) carries them too, so the test runs the real path.

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif|avif|tiff?)$/i;

// A zip the host meant as a folder of photos. By content type where the browser
// set one, else by extension — a Mac picker hands over application/zip, but a
// drag-drop or an awkward OS can leave the type blank.
export function isZipFile(file: { name?: string | null; type?: string | null }): boolean {
    const type = String(file.type || '').toLowerCase();
    if (type === 'application/zip' || type === 'application/x-zip-compressed' || type === 'application/x-zip') {
        return true;
    }
    return /\.zip$/i.test(String(file.name || ''));
}

function mimeForName(name: string): string {
    const m = /\.([a-z0-9]+)$/i.exec(name);
    switch ((m ? m[1] : '').toLowerCase()) {
        case 'jpg': case 'jpeg': return 'image/jpeg';
        case 'png': return 'image/png';
        case 'webp': return 'image/webp';
        case 'gif': return 'image/gif';
        case 'heic': case 'heif': return 'image/heic';
        case 'avif': return 'image/avif';
        case 'tif': case 'tiff': return 'image/tiff';
        default: return 'application/octet-stream';
    }
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
    const ds = new DecompressionStream('deflate-raw');
    const out = await new Response(new Blob([data]).stream().pipeThrough(ds)).arrayBuffer();
    return new Uint8Array(out);
}

// Why a zip yielded no usable photos, for the message the host sees:
//   'not-a-zip'  the bytes are not a zip after all (or truncated past repair)
//   'zip64'      a zip64 archive, which this minimal reader does not open
//   'no-images'  it opened, but held nothing we could read as a photo
export type ZipProblem = 'not-a-zip' | 'zip64' | 'no-images';

export interface ZipImages {
    files: File[];
    skipped: number; // entries passed over (non-image, encrypted, unknown method)
    problem: ZipProblem | null; // null when at least one image came out
}

export async function extractImagesFromZip(file: File): Promise<ZipImages> {
    let bytes: Uint8Array;
    try {
        bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
        return { files: [], skipped: 0, problem: 'not-a-zip' };
    }
    return extractImagesFromBytes(bytes);
}

// The parse, over raw bytes. Reads the central directory for the authoritative
// sizes (so an entry written with a streaming data descriptor is still read
// correctly), then lifts each image entry's data from its local header.
export async function extractImagesFromBytes(bytes: Uint8Array): Promise<ZipImages> {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // The End Of Central Directory record, found by scanning back from the end
    // past any trailing comment.
    const EOCD_SIG = 0x06054b50;
    let eocd = -1;
    const lowest = Math.max(0, bytes.length - 22 - 0xffff);
    for (let i = bytes.length - 22; i >= lowest; i--) {
        if (view.getUint32(i, true) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) return { files: [], skipped: 0, problem: 'not-a-zip' };

    const count = view.getUint16(eocd + 10, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    if (cdOffset === 0xffffffff || count === 0xffff) return { files: [], skipped: 0, problem: 'zip64' };

    const files: File[] = [];
    let skipped = 0;
    let p = cdOffset;
    const decoder = new TextDecoder();

    for (let n = 0; n < count; n++) {
        if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) break;
        const flags = view.getUint16(p + 8, true);
        const method = view.getUint16(p + 10, true);
        const compSize = view.getUint32(p + 20, true);
        const uncompSize = view.getUint32(p + 24, true);
        const nameLen = view.getUint16(p + 28, true);
        const extraLen = view.getUint16(p + 30, true);
        const commentLen = view.getUint16(p + 32, true);
        const localOffset = view.getUint32(p + 42, true);
        const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
        p += 46 + nameLen + extraLen + commentLen;

        const base = name.split('/').pop() || '';
        if (name.endsWith('/')) continue; // a directory entry
        if (name.startsWith('__MACOSX/') || base.startsWith('.')) continue; // Mac resource forks / dotfiles
        if (!IMAGE_EXT.test(base)) { skipped += 1; continue; }

        // Don't guess at anything non-standard: encrypted, zip64-sized, or a
        // compression method other than stored (0) or deflate (8).
        if (flags & 0x0001) { skipped += 1; continue; }
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) { skipped += 1; continue; }
        if (method !== 0 && method !== 8) { skipped += 1; continue; }

        // The local header's own name/extra lengths can differ from the central
        // directory's, so read them here to find where the data begins.
        if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) { skipped += 1; continue; }
        const lNameLen = view.getUint16(localOffset + 26, true);
        const lExtraLen = view.getUint16(localOffset + 28, true);
        const dataStart = localOffset + 30 + lNameLen + lExtraLen;
        if (dataStart + compSize > bytes.length) { skipped += 1; continue; }
        const comp = bytes.subarray(dataStart, dataStart + compSize);

        let raw: Uint8Array;
        try {
            raw = method === 0 ? comp : await inflateRaw(comp);
        } catch {
            skipped += 1;
            continue;
        }
        // A fresh ArrayBuffer-backed copy, so the File does not pin the whole
        // archive buffer alive through a subarray view.
        files.push(new File([raw.slice()], base, { type: mimeForName(base) }));
    }

    return { files, skipped, problem: files.length ? null : 'no-images' };
}
