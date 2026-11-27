import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import GroupsPage from './+page.svelte';
import { ATMOSPHERE_GROUPS_URL } from '#lib/groups/ids.js';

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
				linked: [],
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
	it('shows the groups the person has linked', () => {
		const linked = [
			{ did: 'did:plc:mine', name: 'Mine', handle: 'mine.example', description: null }
		];
		const html = text(page({ linked }));
		expect(html).toContain('Groups you post for');
		expect(links({ linked }).some((link) => link.url.pathname === '/groups/did:plc:mine')).toBe(
			true
		);
		expect(text(page({}))).not.toContain('Groups you post for');
	});

	it('says when the linked groups could not be loaded, under their heading', () => {
		const NOT_LOADED = 'This list could not be loaded. Try again shortly.';
		const html = text(page({ linkedUnavailable: true }));
		const linked = html.indexOf('Groups you post for');
		expect(linked).toBeGreaterThan(-1);
		expect(html.indexOf(NOT_LOADED, linked)).toBeGreaterThan(linked);
		expect(text(page({}))).not.toContain(NOT_LOADED);
	});

	it('links to what Atmosphere groups are, in a new tab, beside what a group is', () => {
		const what = [...page({}).matchAll(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
			.filter(([, href]) => href === ATMOSPHERE_GROUPS_URL)
			.map(([tag, , label]) => [tag, label])[0];
		expect(what?.[0]).toContain('target="_blank"');
		expect(what?.[0]).toContain('rel="noopener noreferrer"');
		expect(text(what?.[1] ?? '').trim()).toBe('What are Atmosphere groups?');
	});
});

describe('making a group', () => {
	const signedIn = { canLink: true, signedIn: true, you: 'did:plc:alice' };
	const WHAT_A_GROUP_IS =
		"A group is a community with its own page that others can find, where members whose role allows it post as the group. Group events are made from the group's page, as the group.";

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
		expect(text(folded)).toContain('Seeing a group or going to its events never needs this.');
		expect(html.indexOf('<details')).toBeGreaterThan(html.indexOf('Groups you post for'));
		expect(page({})).not.toContain('Approve posting');
	});
});
