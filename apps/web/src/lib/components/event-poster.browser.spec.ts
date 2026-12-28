import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { EventCard, EventCoverArt } from '@atmo-dev/kit/events';
import EventPoster from './EventPoster.svelte';
import { coverDate } from './cover-date.js';

const url = 'https://laugh.town/cdn/p/posters/47fee09eaa4c3fab.webp';
const event = {
	did: 'did:plc:host',
	rkey: 'picnic',
	uri: 'at://did:plc:host/community.lexicon.calendar.event/picnic',
	name: 'Picnic',
	startsAt: '2026-07-01T01:00:00Z',
	timezone: 'America/Los_Angeles',
	createdAt: '2026-05-01T00:00:00Z'
};

it('uses the event day or the recorded offset, not the browser timezone', () => {
	expect(coverDate(event)).toBe('Tue, Jun 30');
	expect(coverDate({ startsAt: '2026-07-01T01:00:00+09:00', timezone: 'invalid' })).toBe(
		'Wed, Jul 1'
	);
	expect(coverDate({ startsAt: 'invalid' })).toBe('');
});

it.each([
	['blue', 'blue'],
	['not-a-color', undefined],
	[undefined, undefined]
])(
	'keeps the image until it fails and respects the recorded accent %s',
	async (accentColor, accent) => {
		const theme = accentColor ? { name: 'default', baseColor: 'zinc', accentColor } : undefined;
		const { container } = await render(EventPoster, {
			event: { ...event, theme, poster: { url } }
		});
		const image = container.querySelector('img')!;
		expect(image.src).toBe(url);
		expect(container.querySelector('svg')).toBeNull();
		image.dispatchEvent(new Event('error'));
		await expect.poll(() => image.hidden).toBe(true);
		const expected = await render(EventCoverArt, {
			seed: event.uri,
			design: 'plain',
			accent
		});
		expect(container.querySelector('svg > rect')?.getAttribute('fill')).toBe(
			expected.container.querySelector('svg > rect')!.getAttribute('fill')
		);
		expect(container.querySelector('svg radialGradient')).not.toBeNull();
		expect(container.querySelector('svg text')).toBeNull();
	}
);

it.each([
	['plain', '0', 'radialGradient'],
	['modular', '1', 'g[transform^="translate("]'],
	['geometric', '2', 'circle[r="91"]'],
	['waves', '3', 'path[transform^="translate("]'],
	['gradient', '4', 'rect[opacity=".55"]']
])(
	'uses text-free %s artwork and keeps the title outside the image',
	async (_, suffix, selector) => {
		const { container } = await render(EventPoster, {
			event: { ...event, uri: event.uri + suffix }
		});
		const svg = container.querySelector('svg')!;
		expect(svg.querySelector(selector)).not.toBeNull();
		expect(svg.textContent?.trim()).toBe('');
		expect(container.querySelector('h3')?.textContent).toBe(event.name);
	}
);

it('does not request external posters for private events', async () => {
	const { container } = await render(EventPoster, {
		event: { ...event, poster: { url } },
		link: { href: '/private/picnic' }
	});
	expect(container.querySelector('img')).toBeNull();
	expect(container.querySelector('svg[viewBox="0 0 240 240"]')).not.toBeNull();
});

it.each(['poster', 'uri'])(
	'displays laugh.town %s images using the installed Kit package',
	async (source) => {
		await render(EventCard, {
			event: {
				name: 'Comedy Writing Workshop Series (18+)',
				createdAt: '2026-06-10T06:49:33.074Z',
				startsAt: '2026-11-05T17:30:00-06:00',
				did: 'did:plc:k6owgpe2rkkchoiivxhzp2t4',
				rkey: '3mpeyybund2ib',
				uri: 'at://did:plc:k6owgpe2rkkchoiivxhzp2t4/community.lexicon.calendar.event/3mpeyybund2ib',
				...(source === 'poster'
					? { poster: { url, width: 600, height: 600 } }
					: { uris: [{ uri: url, name: 'Event Image' }] })
			}
		});
		await expect
			.element(page.getByRole('img', { name: 'Comedy Writing Workshop Series (18+)', exact: true }))
			.toHaveAttribute('src', url);
	}
);
