export const width = 1200;
export const height = 630;
const limit = 2 * 1024 * 1024;
const signature = 0x89504e470d0a1a0an;

export type PreviewImage = { mode: 'generated' | 'uploaded'; image: Blob };
export type PreviewChange = PreviewImage | { mode: 'default' };
export type SavedPreview = { mode: PreviewImage['mode']; url: string };

function check(valid: unknown): asserts valid {
	if (!valid) throw new Error('Invalid preview image.');
}

// CRC covers the four-byte chunk name and content, not the length.
function checkChunk(view: DataView, start: number, end: number) {
	let crc = -1;
	for (let i = start + 4; i < end - 4; i++) {
		crc ^= view.getUint8(i);
		for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	check(~crc === view.getInt32(end - 4));
}

// Only the static RGB(A) subset emitted by canvas. Never feed compressed
// metadata, animated frames, alternate profiles or trailing bytes to the decoder.
async function canvasPng(image: Blob) {
	check(image instanceof Blob && image.type === 'image/png' && image.size <= limit);
	const bytes = new Uint8Array(await image.arrayBuffer());
	const view = new DataView(bytes.buffer);
	check(
		view.getBigUint64(0) === signature &&
			view.getUint32(8) === 13 &&
			view.getUint32(12) === 0x49484452
	);
	check(view.getUint32(16) === width && view.getUint32(20) === height);
	check(bytes[24] === 8 && [2, 6].includes(bytes[25]) && !bytes[26] && !bytes[27] && !bytes[28]);
	checkChunk(view, 8, 33);
	const parts = [bytes.subarray(0, 33)];
	let data = 0;
	for (let offset = 33, chunks = 0; offset + 12 <= bytes.length; chunks++) {
		const size = view.getUint32(offset);
		const end = offset + size + 12;
		check(end <= bytes.length && chunks < 2048);
		checkChunk(view, offset, end);
		const tag = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
		if (tag === 'IDAT') {
			data += size;
			parts.push(bytes.subarray(offset, end));
		} else if (tag === 'deBG') {
			// Firefox can append this ancillary chunk to cross-origin canvas exports.
			// Discard it only between the final IDAT and the 12-byte IEND.
			check(data && end === bytes.length - 12);
		} else if (tag === 'IEND') {
			check(data && size === 0 && end === bytes.length);
			return new Blob([...parts, bytes.subarray(offset)], { type: 'image/png' });
		} else {
			// WebKit canvas emits eXIf. Strip it like other known metadata, only before IDAT.
			check(parts.length === 1 && ['sRGB', 'gAMA', 'cHRM', 'pHYs', 'iCCP', 'eXIf'].includes(tag));
		}
		offset = end;
	}
	throw new Error('Incomplete preview image.');
}

function dimensions(view: DataView, type: string) {
	if (
		type === 'image/png' &&
		view.getBigUint64(0) === signature &&
		view.getUint32(12) === 0x49484452
	)
		return [view.getUint32(16), view.getUint32(20)];
	check(type === 'image/jpeg' && view.getUint16(0) === 0xffd8);
	// Skip JPEG metadata up to the baseline or progressive frame header.
	for (let i = 2; i + 9 <= view.byteLength;) {
		const marker = view.getUint16(i);
		if ([0xffc0, 0xffc1, 0xffc2].includes(marker))
			return [view.getUint16(i + 7), view.getUint16(i + 5)];
		const length = view.getUint16(i + 2);
		check(marker >= 0xff00 && marker !== 0xffda && length >= 2);
		i += 2 + length;
	}
	throw new Error('Invalid JPEG.');
}

export async function uploadImage(file: File) {
	check(file.size <= 10 * 1024 * 1024);
	const [w, h] = dimensions(new DataView(await file.arrayBuffer()), file.type);
	check(w && h && w * h <= 32_000_000 && Math.max(w, h) <= 16384);
	return normalize(file, false);
}

export async function generatedImage(reply: unknown, requestId: string) {
	check(reply && typeof reply === 'object' && Object.keys(reply).length === 3);
	check(
		'requestId' in reply &&
			reply.requestId === requestId &&
			'type' in reply &&
			reply.type === 'preview-image'
	);
	check('image' in reply && reply.image instanceof Blob);
	return normalize(await canvasPng(reply.image), true);
}

async function normalize(source: Blob, generated: boolean) {
	const bitmap = await createImageBitmap(source);
	try {
		const { width: w, height: h } = bitmap;
		if (generated) check(w === width && h === height);
		const canvas = new OffscreenCanvas(width, height);
		const context = canvas.getContext('2d');
		check(context);
		const scale = Math.max(width / w, height / h);
		context.drawImage(
			bitmap,
			(width - w * scale) / 2,
			(height - h * scale) / 2,
			w * scale,
			h * scale
		);
		return canvasPng(await canvas.convertToBlob({ type: 'image/png' }));
	} finally {
		bitmap.close();
	}
}
