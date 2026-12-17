import type { EventEditorPrefill } from '@atmo-dev/kit/events';
import type { EventImportPrefill } from '#lib/import-event.js';

/** What the editor says about taking an import now: nothing to lose, the host's work would be
 *  replaced, or it can't take one at all (e.g. while it saves). */
export type ImportState = 'empty' | 'replace' | 'blocked';

/** The editor's import methods, as `bind:this` gives them. */
export interface ImportTarget {
	getImportState(): ImportState;
	/** False when it did nothing. */
	importEvent(prefill: EventEditorPrefill, allowReplace: boolean): boolean;
}

/** Dedupes links by normalized URI and has the source in them exactly once. */
export function mergeLinks(
	fromPrefill: Array<{ uri: string; name: string }>,
	source: string
): Array<{ uri: string; name: string }> {
	const normalize = (u: string) => {
		try {
			const url = new URL(u);
			const path = url.pathname.replace(/\/+$/, '');
			return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
		} catch {
			return u.replace(/\/+$/, '');
		}
	};
	const out: Array<{ uri: string; name: string }> = [];
	const seen = new Set<string>();
	const sourceKey = normalize(source);
	for (const l of fromPrefill) {
		const key = normalize(l.uri);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(key === sourceKey ? { uri: l.uri, name: 'Original event' } : l);
	}
	if (!seen.has(sourceKey)) out.push({ uri: source, name: 'Original event' });
	return out;
}

/** The imported cover as a file, or nothing when it can't be read. */
export async function coverFile(dataUrl: string | undefined): Promise<File | undefined> {
	if (!dataUrl) return undefined;
	try {
		const blob = await (await fetch(dataUrl)).blob();
		const ext = (blob.type.split('/')[1] || 'jpg').split('+')[0];
		return new File([blob], `imported-cover.${ext}`, { type: blob.type });
	} catch (err) {
		console.error('Could not decode imported cover image:', err);
		return undefined;
	}
}

/** The import service's answer, as the editor takes it. */
export function toEditorPrefill(
	imported: EventImportPrefill,
	options: { allowAtmoRsvps: boolean; thumbnailFile?: File }
): EventEditorPrefill {
	return {
		name: imported.name,
		description: imported.description,
		startsAt: imported.startsAt,
		endsAt: imported.endsAt,
		timezone: imported.timezone,
		mode: imported.mode,
		location: imported.location,
		links: mergeLinks(imported.links ?? [], imported.source),
		additionalData: {
			externalSource: {
				url: imported.source,
				rsvpMode: options.allowAtmoRsvps ? 'atmo_too' : 'external_only'
			}
		},
		...(options.thumbnailFile ? { thumbnailFile: options.thumbnailFile } : {})
	};
}
