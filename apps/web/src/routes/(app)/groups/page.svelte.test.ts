import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import GroupsPage from './+page.svelte';
import { ATMOSPHERE_GROUPS_URL } from '#lib/groups/ids.js';

// Noon on 2 January in the zone the test runs in: no one moment is that date in every zone.
const NOON = new Date(2030, 0, 2, 12).toISOString();
const knitters = {
	did: 'did:plc:g',
	name: 'Knitters',
	description: 'We knit on Wednesdays.',
	avatar: null,
	join: 'open',
	next: { title: 'Purl night', startsAt: NOON }
};

function page(data: Record<string, unknown>) {
	return render(GroupsPage, {
		props: {
			data: {
				did: null,
				profile: null,
				preferredSocialClient: null,
				preferredClientLoadFailed: false,
				canPostToBluesky: false,
				isModerator: false,
				pageTitle: 'Groups',
				pageDescription: '',
				server: null,
				q: null,
				view: 'directory',
				directory: [knitters],
				directoryUnavailable: false,
				servers: [],
				serversUnavailable: false,
				groups: [],
				linked: [],
				cursor: null,
				unavailable: false,
				canLink: false,
				signedIn: false,
				notice: null,
				...data
			} as never
		}
	}).body;
}

function links(data: Record<string, unknown>) {
	return [...page(data).matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(
		([, href, text]) => ({
			url: new URL(href.replace(/&amp;/g, '&'), 'https://atmo.test'),
			text: text.replace(/<[^>]+>|\s+/g, ' ').trim()
		})
	);
}

const text = (html: string) => html.replace(/<[^>]+>|\s+/g, ' ').replace(/\s+/g, ' ');

describe('the groups list', () => {
	it('shows each group as a card: its name, how to join, its next event, and what it says of itself', () => {
		const html = page({});
		const row = links({}).find((link) => link.url.pathname === '/groups/did:plc:g');
		expect(row?.text).toBe('Knitters');
		const card = text(html);
		expect(card).toContain('Open');
		expect(card).toContain('Wed, Jan 2');
		expect(card).toContain('Purl night');
		expect(card).toContain('We knit on Wednesdays.');
	});

	it("names how a person gets in, and says nothing for a group whose rule isn't known", () => {
		const group = (join: string | null) => ({ ...knitters, did: `did:plc:${join}`, join });
		const html = text(
			page({ directory: [group('open'), group('approval'), group('invite'), group(null)] })
		);
		expect(html).toContain('Ask to join');
		expect(html).toContain('Invite only');
		expect(html.match(/Open/g)).toHaveLength(1);
	});

	it('says when a group last had an event, when none is coming', () => {
		const html = text(
			page({
				directory: [{ ...knitters, next: undefined, last: { title: 'Old', startsAt: NOON } }]
			})
		);
		expect(html).toContain('Last event Jan 2, 2030');
		expect(html).not.toContain('Purl night');
	});

	it('says an event under way is on now, not when it began', () => {
		const html = text(
			page({ directory: [{ ...knitters, next: { ...knitters.next, onNow: true } }] })
		);
		expect(html).toContain('On now · Purl night');
		expect(html).not.toContain('Jan 2');
	});

	it('keeps a long name or description inside its card, and the whole card is its link', () => {
		const html = page({ directory: [{ ...knitters, name: 'K'.repeat(300) }] });
		expect(html).toContain('min-w-0');
		expect(html).toMatch(/grid-cols-1/);
		expect(html).toContain('line-clamp-3');
		expect(html).toContain('after:absolute after:inset-0');
	});

	it('has a small link to browse by group host, and none on that page itself', () => {
		const by = links({}).find((link) => link.text === 'Browse by group host');
		expect(by?.url.pathname).toBe('/groups');
		expect([...(by?.url.searchParams ?? [])]).toEqual([['by', 'host']]);
		expect(links({ view: 'host' }).some((link) => link.text === 'Browse by group host')).toBe(
			false
		);
	});

	it('lists each server with its count, and links it to its own page', () => {
		const servers = [
			{ server: 'https://pds.example:8443', host: 'pds.example:8443', groups: 4, upcoming: 1 }
		];
		const host = { view: 'host', directory: [], servers };
		expect(text(page(host))).toContain('pds.example:8443 4 groups');
		const all = links(host).find((link) => link.text.startsWith('See all'));
		expect(all?.url.pathname).toBe('/groups');
		expect([...(all?.url.searchParams ?? [])]).toEqual([['server', 'https://pds.example:8443']]);
	});

	it('shows the groups the person has linked, above the list', () => {
		const linked = [
			{ did: 'did:plc:mine', name: 'Mine', handle: 'mine.example', description: null }
		];
		const html = text(page({ linked }));
		expect(html).toContain('Groups you post for');
		expect(html.indexOf('Mine')).toBeLessThan(html.indexOf('Knitters'));
		expect(links({ linked }).some((link) => link.url.pathname === '/groups/did:plc:mine')).toBe(
			true
		);
		expect(text(page({}))).not.toContain('Groups you post for');
	});

	it('says when the linked groups, the servers or the list could not be loaded, under their headings', () => {
		const NOT_LOADED = 'This list could not be loaded. Try again shortly.';
		const html = text(page({ linkedUnavailable: true, directory: [], directoryUnavailable: true }));
		const linked = html.indexOf('Groups you post for');
		expect(linked).toBeGreaterThan(-1);
		expect(html.indexOf(NOT_LOADED, linked)).toBeGreaterThan(linked);
		expect(html).toContain('The groups list could not be loaded. Try again shortly.');
		expect(html).not.toContain('No groups are listed yet.');
		expect(text(page({ view: 'host', directory: [], serversUnavailable: true }))).toContain(
			NOT_LOADED
		);
		expect(text(page({}))).not.toContain(NOT_LOADED);
	});

	it('shows "Your groups" by name', () => {
		const yours = links({
			signedIn: true,
			yourGroups: [
				{ did: 'did:plc:a', name: 'Choir', handle: 'choir.example' },
				{ did: 'did:plc:b', name: 'did:plc:b', handle: null }
			]
		});
		expect(yours.find((link) => link.url.pathname === '/groups/did:plc:a')?.text).toBe('Choir');
		expect(yours.find((link) => link.url.pathname === '/groups/did:plc:b')?.text).toBe('did:plc:b');
		expect(text(page({ signedIn: true, yourGroups: [] }))).toContain(
			"atmo doesn't know of any group you're in yet."
		);
	});

	it('links to what Atmosphere groups are, in a new tab, beside what a group is', () => {
		const what = [...page({}).matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
			.filter(([, href]) => href === ATMOSPHERE_GROUPS_URL)
			.map(([tag, , label]) => [tag, label])[0];
		expect(what?.[0]).toContain('target="_blank"');
		expect(what?.[0]).toContain('rel="noopener noreferrer"');
		expect(text(what?.[1] ?? '').trim()).toBe('What are Atmosphere groups?');
	});

	it('says when no group is listed yet', () => {
		expect(text(page({ directory: [] }))).toContain('No groups are listed yet.');
	});

	it('pages the whole list without a server', () => {
		const next = links({ cursor: 'c2' }).find((link) => link.text.startsWith('More groups'));
		expect([...(next?.url.searchParams ?? [])]).toEqual([['cursor', 'c2']]);
	});
});

describe("a server's list, or a search's", () => {
	const server = { origin: 'https://pds.example', host: 'pds.example' };
	const found = [{ did: 'did:plc:f', name: 'Found', handle: 'f.example', description: 'About' }];

	it('searches only that server, and keeps the server and the search when it pages', () => {
		const view = { view: 'server', server, q: 'knit', groups: found, directory: [], cursor: 'c2' };
		const html = page(view);
		expect(html).toMatch(/<input type="hidden" name="server" value="https:\/\/pds\.example"/);
		expect(html).toMatch(/name="q"[^>]*value="knit"|value="knit"[^>]*name="q"/);
		const next = links(view).find((link) => link.text.startsWith('More groups'));
		expect([...(next?.url.searchParams ?? [])]).toEqual([
			['server', 'https://pds.example'],
			['q', 'knit'],
			['cursor', 'c2']
		]);
	});

	it("shows each group's picture where one is kept, in every list, and the icon where none is", () => {
		const src = (did: string) => `/groups/${did}/picture/bafkrei${did.slice(-1)}`;
		const pictured = (entry: { did: string }) => ({ ...entry, avatar: src(entry.did) });
		const entry = (did: string) => ({ did, name: did, handle: null, description: null });
		const pictures = (html: string) =>
			[...html.matchAll(/<img src="([^"]+)"/g)].map(([, address]) => address);

		const listed = {
			signedIn: true,
			directory: [pictured(knitters), { ...knitters, did: 'did:plc:u' }],
			linked: [pictured(entry('did:plc:l'))],
			yourGroups: [pictured(entry('did:plc:y')), entry('did:plc:n')]
		};
		expect(pictures(page(listed))).toEqual(
			['did:plc:y', 'did:plc:l', 'did:plc:g'].map((did) => src(did))
		);
		const one = { view: 'server', server, directory: [], groups: [pictured(entry('did:plc:f'))] };
		expect(pictures(page(one))).toEqual([src('did:plc:f')]);
	});

	it('lists what a search found, under what it was', () => {
		const html = text(page({ q: 'knit' }));
		expect(html).toContain('Groups matching “knit”');
		expect(html).toContain('Knitters');
		const none = text(page({ q: 'knit', directory: [] }));
		expect(none).toContain('No group matches “knit”.');
		expect(none).toContain('See all groups');
	});

	it("says a server's list is empty, or could not be loaded", () => {
		const view = { view: 'server', server, directory: [] };
		expect(text(page({ ...view, q: 'x' }))).toContain('No group matches that.');
		expect(text(page(view))).toContain('No groups at this server yet.');
		expect(text(page({ ...view, unavailable: true }))).toContain(
			'The groups list could not be loaded.'
		);
	});
});

describe('making a group', () => {
	const signedIn = { canLink: true, signedIn: true, you: 'did:plc:alice' };

	it("opens the group host's own page for it, in a new tab, and says where its events are posted from", () => {
		const html = page({ ...signedIn, newGroupUrl: 'https://host.example/new' });
		const make = html.match(/<a[^>]*href="https:\/\/host\.example\/new"[^>]*>([\s\S]*?)<\/a>/);
		expect(make?.[0]).toContain('target="_blank"');
		expect(make?.[0]).toContain('rel="noopener noreferrer"');
		expect(text(make?.[1] ?? '')).toContain('Make a group');
		expect(text(html)).toContain(
			"Make it at the group host, then post its events from the group's page here."
		);
		expect(text(html)).not.toMatch(/\blink it\b|Link group/i);
	});

	it("puts the person's own groups above Make a group, and asks for the permission there when it's missing", () => {
		const yourGroups = [{ did: 'did:plc:a', name: 'Choir', handle: null }];
		const linked = [{ did: 'did:plc:mine', name: 'Mine', handle: null, description: null }];
		const listed = text(
			page({ ...signedIn, newGroupUrl: 'https://host.example/new', yourGroups, linked })
		);
		expect(listed.indexOf('Choir')).toBeLessThan(listed.indexOf('Make a group'));
		expect(listed.indexOf('Mine')).toBeLessThan(listed.indexOf('Make a group'));

		const asked = text(
			page({
				...signedIn,
				newGroupUrl: 'https://host.example/new',
				yourGroups: null,
				access: 'ask'
			})
		);
		expect(asked).toContain('Your groups');
		expect(asked.indexOf('Your groups')).toBeLessThan(asked.indexOf('Allow joining groups'));
		expect(asked.indexOf('Allow joining groups')).toBeLessThan(asked.indexOf('Make a group'));
		expect(asked).not.toContain("atmo doesn't know of any group you're in yet.");
	});

	it("says the person's groups could not be loaded, rather than leaving them out", () => {
		const shown = text(page({ ...signedIn, yourGroups: null, yourGroupsUnavailable: true }));
		expect(shown).toContain('Your groups');
		expect(shown).toContain('Your groups could not be loaded. Try again shortly.');
		expect(shown).not.toContain("You aren't in any group");
	});

	it('offers no Make a group without a group host to make it at', () => {
		const html = page({ ...signedIn, newGroupUrl: null });
		expect(text(html)).not.toContain('Make a group');
	});

	it('words posting for a group by its address as posting, folded below the lists', () => {
		const linked = [
			{ did: 'did:plc:mine', name: 'Mine', handle: 'mine.example', description: null }
		];
		const html = page({ ...signedIn, linked });
		const folded = html.match(/<details[\s\S]*?<\/details>/)?.[0] ?? '';
		expect(text(folded)).toContain("Post events for a group that isn't listed here?");
		expect(folded).toMatch(/<form[^>]*method="POST"[^>]*action="\/oauth\/group\/link"/);
		expect(text(folded)).toContain('Approve posting');
		expect(text(folded)).toContain(
			"Enter the group's address. You'll approve atmo at the group host to post events as the group. It only works if your role in the group allows posting."
		);
		expect(text(folded)).toContain(
			"Members don't need this to join a group or to go to its events."
		);
		expect(html.indexOf('<details')).toBeGreaterThan(html.indexOf('Groups you post for'));
		expect(page({})).not.toContain('Approve posting');
	});
});

it.each(['directory', 'server'])(
	'keeps paging an empty %s page without ruling out matches',
	(view) => {
		const html = page({
			view,
			directory: [],
			groups: [],
			cursor: 'next',
			q: 'knit',
			server: view === 'server' ? { origin: 'https://host.example', host: 'host.example' } : null
		});
		expect(html).toContain('No groups to show on this page.');
		expect(html).toContain('More groups');
		expect(html).not.toContain('No group matches');
	}
);
