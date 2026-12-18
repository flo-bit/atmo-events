import { crc32, inflateSync } from 'node:zlib';

export const previewLimit = 2 * 1024 * 1024;

// Only the editor's normalized canvas output: 8-bit RGB(A), one frame, no
// ancillary chunks, metadata, trailing payloads or unbounded decompression.
export function validPreviewPng(bytes: Uint8Array) {
	if (bytes.length < 57 || bytes.length > previewLimit) return false;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	if (view.getBigUint64(0) !== 0x89504e470d0a1a0an) return false;
	const compressed = new Uint8Array(bytes.length);
	let size = 0;
	let stride = 0;
	for (let offset = 8; offset + 12 <= bytes.length;) {
		const length = view.getUint32(offset);
		const data = offset + 8;
		const end = data + length;
		if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== view.getUint32(end))
			return false;
		const type = view.getUint32(offset + 4);
		if (offset === 8) {
			if (
				type !== 0x49484452 || // IHDR
				length !== 13 ||
				view.getUint32(data) !== 1200 ||
				view.getUint32(data + 4) !== 630 ||
				bytes[data + 8] !== 8 ||
				![2, 6].includes(bytes[data + 9]) ||
				bytes[data + 10] ||
				bytes[data + 11] ||
				bytes[data + 12]
			)
				return false;
			stride = 1 + 1200 * (bytes[data + 9] === 6 ? 4 : 3);
		} else if (type === 0x49444154) {
			// IDAT
			compressed.set(bytes.subarray(data, end), size);
			size += length;
		} else {
			if (type !== 0x49454e44 || length || end + 4 !== bytes.length || !size) return false; // IEND
			try {
				const expected = stride * 630;
				// Node's type declaration omits the info:true return shape.
				const result = inflateSync(compressed.subarray(0, size), {
					info: true,
					maxOutputLength: expected
				}) as unknown as { buffer: Uint8Array; engine: { bytesWritten: number } };
				if (result.engine.bytesWritten !== size || result.buffer.length !== expected) return false;
				for (let row = 0; row < expected; row += stride) if (result.buffer[row] > 4) return false;
				return true;
			} catch {
				return false;
			}
		}
		offset = end + 4;
	}
	return false;
}
