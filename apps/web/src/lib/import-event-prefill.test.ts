import { describe, expect, it } from 'vitest';
import { mergeLinks, toEditorPrefill } from './import-event-prefill.js';

describe('mergeLinks', () => {
	it('adds the source once, named as the original event', () => {
		expect(mergeLinks([{ uri: 'https://a.test', name: 'A' }], 'https://lu.ma/x')).toEqual([
			{ uri: 'https://a.test', name: 'A' },
			{ uri: 'https://lu.ma/x', name: 'Original event' }
		]);
	});

	it('takes a link that is the source, however written, as the source', () => {
		expect(
			mergeLinks(
				[
					{ uri: 'https://LU.MA/x/', name: 'Tickets' },
					{ uri: 'https://lu.ma/x', name: 'Again' }
				],
				'https://lu.ma/x'
			)
		).toEqual([{ uri: 'https://LU.MA/x/', name: 'Original event' }]);
	});
});

describe('toEditorPrefill', () => {
	const imported = { source: 'https://lu.ma/x', name: 'Dinner', imageDataUrl: 'data:,' };

	it('records the source and the RSVP choice, and leaves the data URL out', () => {
		const prefill = toEditorPrefill(imported, { allowAtmoRsvps: false });
		expect(prefill.additionalData).toEqual({
			externalSource: { url: 'https://lu.ma/x', rsvpMode: 'external_only' }
		});
		expect(prefill).not.toHaveProperty('imageDataUrl');
		expect(prefill).not.toHaveProperty('thumbnailFile');
		expect(prefill.links).toEqual([{ uri: 'https://lu.ma/x', name: 'Original event' }]);
	});

	it('takes the cover as a file', () => {
		const file = new File(['x'], 'imported-cover.png', { type: 'image/png' });
		const prefill = toEditorPrefill(imported, { allowAtmoRsvps: true, thumbnailFile: file });
		expect(prefill.thumbnailFile).toBe(file);
		expect(prefill.additionalData).toEqual({
			externalSource: { url: 'https://lu.ma/x', rsvpMode: 'atmo_too' }
		});
	});
});
