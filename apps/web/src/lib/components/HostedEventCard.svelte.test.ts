import { describe, expect, it, vi } from 'vitest';
import { render } from 'svelte/server';
vi.mock('#lib/atproto/auth.svelte.js', () => ({ user: { did: null } }));
import HostedEventCard from './HostedEventCard.svelte';

const event = {
	uri: 'at://did:plc:g/community.lexicon.calendar.event/3levent',
	cid: 'cid',
	did: 'did:plc:g',
	rkey: '3levent',
	name: 'Purl night',
	startsAt: '2030-01-02T12:00:00.000Z',
	createdAt: '2029-12-01T00:00:00.000Z',
	mode: 'community.lexicon.calendar.event#inperson',
	status: 'community.lexicon.calendar.event#scheduled'
};

const card = (props: Record<string, unknown>) =>
	render(HostedEventCard, { props: { event, ...props } as never }).body;

describe('the event card', () => {
	it('names the group below the title when the event was written as one', () => {
		const html = card({ group: 'Knitters' });
		expect(html).toContain('Purl night');
		expect(html).toContain('Knitters');
		expect(html.indexOf('Knitters')).toBeGreaterThan(html.indexOf('Purl night'));
	});

	it('names no group otherwise', () => {
		expect(card({})).not.toContain('Knitters');
		expect(card({ group: undefined })).toContain('Purl night');
	});
});
