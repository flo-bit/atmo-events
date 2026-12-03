import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';

// The link preview tags the app layout writes into the head, as a preview bot reads them.
const { page } = vi.hoisted(() => ({
	page: { url: new URL('https://atmo.example/'), data: {} as App.PageData }
}));
vi.mock('$app/state', () => ({ page }));
vi.mock('$app/navigation', () => ({ afterNavigate: () => {} }));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: { isLoggedIn: false, did: null, profile: null },
	logout: vi.fn(),
	resumeLogin: vi.fn(async () => null)
}));
vi.mock('#lib/components/AppFooter.svelte', () => ({ default: () => {} }));
vi.mock('#lib/private-events/server/spaces-server.js', () => ({ spacesServer: () => null }));

const Layout = (await import('./+layout.svelte')).default;
const { load } = await import('./invite/[id]/+page.server');

function head(data: App.PageData, url: string) {
	page.url = new URL(url);
	page.data = data;
	return render(Layout, {
		props: { children: createRawSnippet(() => ({ render: () => '<div></div>' })) }
	}).head;
}

function invite(id: string) {
	const url = `https://atmo.example/invite/${id}`;
	const data = load({ url: new URL(url), setHeaders: () => {}, params: { id } } as never);
	return head(data, url);
}

beforeEach(() => {
	page.data = {};
});

describe('an invite link’s preview', () => {
	it('is a fixed title, line and picture', () => {
		const tags = invite('aaaaaaaaaaaaaaaaaaaaaa');
		expect(tags).toContain('<meta property="og:title" content="You\'re invited"/>');
		expect(tags).toContain(
			'<meta property="og:description" content="A private event on atmo.rsvp."/>'
		);
		expect(tags).toContain('<meta name="description" content="A private event on atmo.rsvp."/>');
		expect(tags).toContain(
			'<meta property="og:image" content="https://atmo.example/og-invite.png"/>'
		);
		expect(tags).toContain(
			'<meta name="twitter:image" content="https://atmo.example/og-invite.png"/>'
		);
		expect(tags).toContain('<meta name="twitter:card" content="summary_large_image"/>');
		expect(tags).not.toContain('og:url');
		expect(tags).not.toContain('canonical');
	});

	it('is the same for every link, made up or not', () => {
		const first = invite('aaaaaaaaaaaaaaaaaaaaaa');
		expect(first).not.toContain('aaaaaaaaaaaaaaaaaaaaaa');
		expect(invite('bbbbbbbbbbbbbbbbbbbbbb')).toBe(first);
		expect(invite('%3Cnot-an-id%3E')).toBe(first);
	});
});

describe('noPreview', () => {
	it('still leaves out every description and social tag', () => {
		const tags = head({ pageTitle: 'Secret', noPreview: true }, 'https://atmo.example/x');
		expect(tags).not.toContain('og:');
		expect(tags).not.toContain('twitter:');
		expect(tags).not.toContain('name="description"');
	});
});
