import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import GroupsPage from './+page.svelte';
import { ATMOSPHERE_GROUPS_URL } from '#lib/groups/ids.js';

const upcoming = {
	did: 'did:plc:g',
	name: 'Knitters',
	handle: 'knit.example',
	// Noon on 2 January in the zone the test runs in: no one moment is that date in every zone.
	next: { title: 'Purl night', startsAt: new Date(2030, 0, 2, 12).toISOString() }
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
				upcoming: [upcoming],
				servers: [],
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
	it("shows each group with an event coming by its next event's title and date", () => {
		const row = links({}).find((link) => link.url.pathname === '/groups/did:plc:g');
		expect(row?.text).toContain('Knitters');
		expect(row?.text).toContain('Purl night');
		expect(row?.text).toMatch(/Wed, Jan 2/);
	});

	it('counts each server’s groups and links it to its own page', () => {
		const servers = [
			{ server: 'https://pds.example:8443', host: 'pds.example:8443', groups: 4, upcoming: 1 }
		];
		expect(text(page({ servers }))).toContain('pds.example:8443 4 groups, 1 with events coming up');
		const all = links({ servers }).find((link) => link.text.startsWith('See all'));
		expect(all?.url.pathname).toBe('/groups');
		expect([...(all?.url.searchParams ?? [])]).toEqual([['server', 'https://pds.example:8443']]);
	});

	it('shows the groups the person has linked, above the list', () => {
		const linked = [
			{ did: 'did:plc:mine', name: 'Mine', handle: 'mine.example', description: null }
		];
		const html = text(page({ linked }));
		expect(html).toContain('Groups you post for');
		expect(html.indexOf('Mine')).toBeLessThan(html.indexOf('Groups with events coming up'));
		expect(links({ linked }).some((link) => link.url.pathname === '/groups/did:plc:mine')).toBe(
			true
		);
		expect(text(page({}))).not.toContain('Groups you post for');
	});

	it('says when the linked groups or the servers could not be loaded, under their headings', () => {
		const NOT_LOADED = 'This list could not be loaded. Try again shortly.';
		const html = text(page({ linkedUnavailable: true, serversUnavailable: true }));
		const [linked, servers] = [html.indexOf('Groups you post for'), html.indexOf('All groups')];
		expect(linked).toBeGreaterThan(-1);
		expect(servers).toBeGreaterThan(-1);
		expect(html.indexOf(NOT_LOADED, linked)).toBeLessThan(html.indexOf('Groups with events'));
		expect(html.indexOf(NOT_LOADED, servers)).toBeGreaterThan(servers);
		expect(text(page({}))).not.toContain(NOT_LOADED);
	});

	it('shows "Your groups" by name, with a handle only where one is known', () => {
		const yours = links({
			signedIn: true,
			yourGroups: [
				{ did: 'did:plc:a', name: 'Choir', handle: 'choir.example' },
				{ did: 'did:plc:b', name: 'did:plc:b', handle: null }
			]
		});
		expect(yours.find((link) => link.url.pathname === '/groups/did:plc:a')?.text).toMatch(
			/^Choir\s+@choir\.example$/
		);
		expect(yours.find((link) => link.url.pathname === '/groups/did:plc:b')?.text).toBe('did:plc:b');
		expect(text(page({ signedIn: true, yourGroups: [] }))).toContain(
			"atmo doesn't know of any group you're in yet."
		);
	});

	it('says how many of "Your groups" aren\'t shown, in place of knowing of none', () => {
		const html = text(page({ signedIn: true, yourGroups: [], yourGroupsNotShown: 3 }));
		expect(html).toContain("3 more groups aren't shown.");
		expect(html).not.toContain("atmo doesn't know of any group you're in yet.");
		expect(text(page({ signedIn: true, yourGroups: [], yourGroupsNotShown: 1 }))).toContain(
			"1 more group isn't shown."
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

	it('pages the whole list without a server', () => {
		const next = links({ cursor: 'c2' }).find((link) => link.text.startsWith('More groups'));
		expect([...(next?.url.searchParams ?? [])]).toEqual([['cursor', 'c2']]);
	});
});

describe("a server's list, or a search's", () => {
	const server = { origin: 'https://pds.example', host: 'pds.example' };
	const found = [{ did: 'did:plc:f', name: 'Found', handle: 'f.example', description: 'About' }];

	it('searches only that server, and keeps the server and the search when it pages', () => {
		const html = page({ server, q: 'knit', groups: found, upcoming: [], cursor: 'c2' });
		expect(html).toMatch(/<input type="hidden" name="server" value="https:\/\/pds\.example"/);
		expect(html).toMatch(/name="q"[^>]*value="knit"|value="knit"[^>]*name="q"/);
		const next = links({ server, q: 'knit', groups: found, cursor: 'c2' }).find((link) =>
			link.text.startsWith('More groups')
		);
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
			upcoming: [pictured(upcoming), { ...upcoming, did: 'did:plc:u' }],
			linked: [pictured(entry('did:plc:l'))],
			yourGroups: [pictured(entry('did:plc:y')), entry('did:plc:n')]
		};
		expect(pictures(page(listed))).toEqual(
			['did:plc:y', 'did:plc:l', 'did:plc:g'].map((did) => src(did))
		);
		expect(pictures(page({ q: 'k', groups: [pictured(entry('did:plc:f'))] }))).toEqual([
			src('did:plc:f')
		]);
	});

	it('lists what was found, not the groups with an event coming', () => {
		const html = text(page({ q: 'knit', groups: found, upcoming: [upcoming] }));
		expect(html).toContain('Groups matching “knit”');
		expect(html).toContain('Found');
		expect(html).not.toContain('Purl night');
		expect(text(page({ q: 'knit', groups: [] }))).toContain('No group matches that.');
	});
});

describe('making a group', () => {
	const signedIn = { canLink: true, signedIn: true, you: 'did:plc:alice' };
	const WHAT_A_GROUP_IS =
		"A group is a community with its own page that others can find and ask to join, where members whose role allows it post as the group. Group events are made from the group's page, as the group.";

	it("opens the group host's own page for it, in a new tab, and says where its events are posted from", () => {
		const html = page({ ...signedIn, newGroupUrl: 'https://host.example/new' });
		const make = html.match(/<a[^>]*href="https:\/\/host\.example\/new"[^>]*>([\s\S]*?)<\/a>/);
		expect(make?.[0]).toContain('target="_blank"');
		expect(make?.[0]).toContain('rel="noopener noreferrer"');
		expect(text(make?.[1] ?? '')).toContain('Make a group');
		expect(text(html)).toContain(
			"Make the group at the group host, then post its events from the group's page here."
		);
		expect(text(html)).toContain(WHAT_A_GROUP_IS);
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
