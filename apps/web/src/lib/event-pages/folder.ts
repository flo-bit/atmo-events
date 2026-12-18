import { EVENT_COLLECTION, PRIVATE_CALENDAR_TYPE, RSVP_COLLECTION } from '../private-events/ids';

// A deliberately small subset of Minis folders: never silently publish a project tree.
const mime = {
	html: 'text/html',
	css: 'text/css',
	js: 'text/javascript',
	mjs: 'text/javascript',
	json: 'application/json',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
	svg: 'image/svg+xml',
	gif: 'image/gif',
	woff2: 'font/woff2',
	ico: 'image/x-icon'
};
const actions = 'action=create&action=update&action=delete';
export const publicRsvpScope = `repo:${RSVP_COLLECTION}?${actions}`;
export const pageScopes = [
	publicRsvpScope,
	`space:${PRIVATE_CALENDAR_TYPE}?authority=*&collection=${RSVP_COLLECTION}&${actions}`,
	`repo:${EVENT_COLLECTION}?action=read`
];
export type Asset = { path: string; bytes: Uint8Array<ArrayBuffer> };
export const invitationCategory = 'event-invitation';
export type Screenshot = { src: string; sizes?: string };
export type Folder = {
	name: string;
	scopes: string[];
	files: Asset[];
	categories?: string[];
	screenshots?: Screenshot[];
};
export const maxCategories = 32;
export const maxScreenshots = 8;
export const maxBytes = 10 * 1024 * 1024;
export const maxFiles = 100;

export function resource(path: string) {
	const parts = path.split('/');
	const extension = path.split('.').pop()?.toLowerCase() as keyof typeof mime;
	if (
		path.length > 512 ||
		parts.some((p) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*$/.test(p) || p === 'node_modules') ||
		!Object.hasOwn(mime, extension) ||
		!path.includes('.') ||
		path === 'manifest.json'
	)
		throw new Error('Choose a built folder with only web files.');
	return {
		url: path === 'index.html' ? '/' : '/' + parts.map(encodeURIComponent).join('/'),
		type: mime[extension]
	};
}

// Match local MASL resource keys, never resolve a URL against the app or a tile.
export function screenshotPath(src: unknown) {
	if (typeof src !== 'string' || src.length > 512) return null;
	const path = src.replace(/^\.?\//, '');
	try {
		const file = resource(decodeURIComponent(path));
		if (file.url !== '/' + path || !/^image\/(png|jpeg|webp)$/.test(file.type)) return null;
		return file;
	} catch {
		return null;
	}
}

export function checkFolder(folder: Folder) {
	const { name, scopes, files } = folder;
	if (typeof name !== 'string' || !name.trim() || name.length > 100)
		throw new Error('Give the page a short name in manifest.json.');
	if (
		!Array.isArray(scopes) ||
		scopes.length > pageScopes.length ||
		!scopes.every((s) => pageScopes.includes(s)) ||
		new Set(scopes).size !== scopes.length
	)
		throw new Error('This page asks for unsupported permissions.');
	if (!files.some((f) => f.path === 'index.html' && f.bytes.length))
		throw new Error('Choose a folder with index.html at the top.');
	if (files.length > maxFiles || files.reduce((n, f) => n + f.bytes.length, 0) > maxBytes)
		throw new Error('Choose up to 100 files and 10 MB.');
	if (new Set(files.map((f) => resource(f.path).url)).size !== files.length)
		throw new Error('Duplicate file.');
	const tags = folder.categories ?? [];
	if (
		!Array.isArray(tags) ||
		tags.length > maxCategories ||
		tags.some(
			(tag) => typeof tag !== 'string' || !tag.trim() || tag.length > 64 || /\p{Cc}/u.test(tag)
		)
	)
		throw new Error('Invalid template categories.');
	const categories = [...new Set([...tags, invitationCategory])];
	if (categories.length > maxCategories) throw new Error('Too many template categories.');
	const shots = folder.screenshots ?? [];
	if (!Array.isArray(shots) || shots.length > maxScreenshots)
		throw new Error('Include at most eight screenshots.');
	const screenshots = shots.map((shot) => {
		const file = screenshotPath(shot?.src);
		const sizes = shot?.sizes;
		if (
			!file ||
			!files.some((asset) => resource(asset.path).url === file.url && asset.bytes.length > 0) ||
			(sizes !== undefined &&
				(typeof sizes !== 'string' ||
					sizes.length > 100 ||
					!/^(?:any|[1-9]\d{0,4}x[1-9]\d{0,4})(?: (?:any|[1-9]\d{0,4}x[1-9]\d{0,4}))*$/i.test(
						sizes
					)))
		)
			throw new Error('Choose a local PNG, JPEG or WebP screenshot with valid dimensions.');
		return { src: file.url, ...(sizes && { sizes }) };
	});
	return { name, scopes, files, categories, ...(screenshots.length && { screenshots }) };
}

// Finder and Explorer add these to otherwise publishable folders. Never read or upload them.
export function isSystemFile(file: File) {
	return /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(file.name);
}

// Capture the entry during the drop event. Directory readers may return several batches.
export async function droppedFolder(root: FileSystemEntry | null) {
	if (!root?.isDirectory) throw new Error('Drop one folder.');
	const entries: FileSystemEntry[] = [root];
	const files: File[] = [];
	const paths = new Map<File, string>();
	for (const entry of entries) {
		if (entry.isDirectory) {
			const reader = (entry as FileSystemDirectoryEntry).createReader();
			while (true) {
				const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
					reader.readEntries(resolve, reject)
				);
				if (!batch.length) break;
				entries.push(...batch);
				if (entries.length > 500) throw new Error('Choose a built folder with only web files.');
			}
		} else {
			const file = await new Promise<File>((resolve, reject) =>
				(entry as FileSystemFileEntry).file(resolve, reject)
			);
			paths.set(file, entry.fullPath.slice(1));
			files.push(file);
		}
	}
	return readFolder(files, (file) => paths.get(file)!);
}

export async function readFolder(
	list: FileList | File[],
	pathOf = (file: File) => file.webkitRelativePath
) {
	const files = [...list].filter((file) => !isSystemFile(file));
	if (files.length > maxFiles + 1 || files.reduce((n, f) => n + f.size, 0) > maxBytes)
		throw new Error('Choose up to 100 files and 10 MB.');
	const root = files.length ? pathOf(files[0]).split('/')[0] : '';
	const assets: Asset[] = [];
	let name = root || 'Event page';
	let scopes: string[] = [];
	let categories: string[] | undefined;
	let screenshots: Screenshot[] | undefined;
	for (const file of files) {
		const path = pathOf(file).slice(root.length + 1);
		if (path === 'manifest.json') {
			if (file.size > 65536) throw new Error('Manifest too large.');
			const manifest = JSON.parse(await file.text());
			name = manifest.name ?? name;
			categories = manifest.categories;
			screenshots = manifest.screenshots;
			scopes = manifest.protocols?.atproto?.scopes ?? [];
		} else {
			resource(path);
			assets.push({ path, bytes: new Uint8Array(await file.arrayBuffer()) });
		}
	}
	return checkFolder({ name, scopes, files: assets, categories, screenshots });
}
