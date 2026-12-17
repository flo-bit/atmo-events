import { beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { setRefresh } from '#lib/meet/test-app.js';
import '../../../app.css';
import { inviteLinkDate } from '../invite-link-date';
import InviteLinks from './InviteLinks.svelte';

const mocks = vi.hoisted(() => ({ create: vi.fn(), revoke: vi.fn(), showLogin: vi.fn() }));
vi.mock('../invites.remote', () => ({
	createInviteLink: mocks.create,
	revokeInviteLink: mocks.revoke
}));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	atProtoLoginModalState: { show: mocks.showLogin }
}));

/** What a locator's first element says, with runs of white space as one; empty until it is there. */
const textOf = (locator: { elements(): Element[] }) =>
	(locator.elements()[0]?.textContent ?? '').replace(/\s+/g, ' ').trim();

const ID = 'aaaaaaaaaaaaaaaaaaaaaa';
const URL_MADE = `https://atmo.rsvp/invite/${ID}#${'s'.repeat(43)}`;
const LINK = { id: ID, createdAt: Date.parse('2026-12-02T10:00:00Z') };
const refreshed = vi.fn(async () => {});
let clipboard: string[];

beforeEach(() => {
	vi.resetAllMocks();
	setRefresh(refreshed);
	clipboard = [];
	Object.defineProperty(navigator, 'clipboard', {
		configurable: true,
		value: { writeText: async (text: string) => void clipboard.push(text) }
	});
	mocks.create.mockResolvedValue({ state: 'made', url: URL_MADE, link: LINK });
	mocks.revoke.mockResolvedValue(undefined);
});

const copyButton = () =>
	page.getByRole('button', { name: /copy invite link|new invite link|link copied/i });

describe('a host’s invite links', () => {
	it('copies a custom link with the secret only after the fragment delimiter', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK], custom: true });
		await copyButton().click();
		const custom = URL_MADE.replace('#', '/page#');
		await expect.poll(() => clipboard).toEqual([custom]);
		const toggle = page.getByRole('checkbox', { name: 'Use custom invitation' });
		await toggle.click();
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toHaveValue(URL_MADE);
		await page.getByRole('button', { name: 'Copy invite link' }).click();
		await toggle.click();
		await copyButton().click();
		await expect.poll(() => clipboard).toEqual([custom, URL_MADE, custom]);
		expect(mocks.create).toHaveBeenCalledOnce();
		await page.getByRole('button', { name: 'Revoke' }).click();
		await expect
			.element(page.getByRole('textbox', { name: 'Invite link' }))
			.not.toBeInTheDocument();
	});
	it('makes a link, copies it, shows it, and reads the page again', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [] });
		expect(page.getByRole('listitem').elements()).toHaveLength(0);
		expect(page.getByRole('checkbox').elements()).toHaveLength(0);
		await copyButton().click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ rkey: '3kabc' });
		expect(clipboard).toEqual([URL_MADE]);
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toHaveValue(URL_MADE);
		expect(refreshed).toHaveBeenCalledOnce();
	});

	it('copies before it reads the page again, while the click still allows it', async () => {
		const order: string[] = [];
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async () => void order.push('copy') }
		});
		refreshed.mockImplementation(async () => void order.push('refresh'));
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => order).toEqual(['copy', 'refresh']);
	});

	it('says it makes a new link when links exist and none was made on this visit', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		await expect.element(page.getByRole('button', { name: 'New invite link' })).toBeVisible();
		expect(page.getByRole('button', { name: 'Copy invite link' }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'New invite link' }).click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		expect(mocks.create).toHaveBeenCalledOnce();
	});

	it('copies the same link again rather than making another', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		await copyButton().click();
		await expect.poll(() => clipboard).toEqual([URL_MADE, URL_MADE]);
		expect(mocks.create).toHaveBeenCalledOnce();
	});

	it('still shows the link when the browser refuses the clipboard', async () => {
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: { writeText: async () => Promise.reject(new Error('denied')) }
		});
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toHaveValue(URL_MADE);
		expect(page.getByRole('button', { name: 'Link copied' }).elements()).toHaveLength(0);
	});

	it('asks the host to sign in again first when their sign-in would end before the event', async () => {
		mocks.create.mockResolvedValue({ state: 'sign-in' });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect
			.poll(() => textOf(page.getByRole('alert')))
			.toContain('Sign in again first, so the link is likely to last until the event ends.');
		expect(clipboard).toEqual([]);
		expect(page.getByRole('textbox', { name: 'Invite link' }).elements()).toHaveLength(0);
		await page.getByRole('button', { name: 'Sign in again' }).click();
		expect(mocks.showLogin).toHaveBeenCalledOnce();
	});

	it('says when an event is too far off, and when there are too many links', async () => {
		mocks.create.mockResolvedValue({ state: 'too-far' });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('probably too far off');
		expect(page.getByRole('button', { name: 'Sign in again' }).elements()).toHaveLength(0);
		mocks.create.mockResolvedValue({ state: 'too-many' });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('Revoke a link');
	});

	it('shows a refusal in its own words', async () => {
		mocks.create.mockRejectedValue({ status: 409, body: { message: 'Not just now.' } });
		render(InviteLinks, { rkey: '3kabc', links: [] });
		await copyButton().click();
		await expect.poll(() => textOf(page.getByRole('alert'))).toContain('Not just now.');
	});

	it('lists the links that exist, and revokes one', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		const row = page.getByRole('listitem');
		await expect.poll(() => textOf(row)).toMatch(/^Invite link from .+ Revoke$/);
		// Never the link itself: its secret is kept nowhere.
		expect(row.element().textContent).not.toContain(ID);
		await row.getByRole('button', { name: 'Revoke' }).click();
		await expect
			.poll(() => mocks.revoke)
			.toHaveBeenCalledExactlyOnceWith({ rkey: '3kabc', id: ID });
		await expect.poll(() => refreshed).toHaveBeenCalledOnce();
	});

	/** The list in a column as wide as the event page's sidebar. */
	function inColumn(width: number, links: { id: string; createdAt: number }[]) {
		const column = document.createElement('div');
		column.style.width = `${width}px`;
		document.body.appendChild(column);
		render(InviteLinks, { target: column, props: { rkey: '3kabc', links } });
		return column;
	}
	/** Each row's date, its Revoke button, and the height of one line of its text. */
	function rows(column: HTMLElement) {
		return [...column.querySelectorAll('li')].map((row) => {
			const date = row.querySelector(':scope > span') as HTMLElement;
			return {
				date,
				shown: (date.lastChild?.textContent ?? '').trim(),
				revoke: row.querySelector('button')!.getBoundingClientRect(),
				lineHeight: parseFloat(getComputedStyle(date).lineHeight)
			};
		});
	}
	const thisYear = new Date().getFullYear();
	const at = (month: number, day: number, hour: number, minute: number, year = thisYear) =>
		new Date(year, month, day, hour, minute).getTime();

	it('fits a link’s row on one line of the sidebar, with Revoke beside it', async () => {
		// The narrowest the event page's sidebar gets beside the event (14rem), and the widest
		// date this year can give: two-digit day and hour.
		const column = inColumn(224, [{ id: ID, createdAt: at(8, 28, 22, 48) }]);
		await expect.poll(() => rows(column)).toHaveLength(1);
		const [row] = rows(column);
		// The day and the time, and no year in the current one.
		expect(row.shown).toMatch(/28/);
		expect(row.shown).toMatch(/48/);
		expect(row.shown).not.toContain(String(thisYear));
		expect(row.shown).not.toMatch(/Link from/);
		// One line, all of it shown, and Revoke inside the column.
		expect(row.date.getBoundingClientRect().height).toBeLessThan(row.lineHeight * 1.5);
		expect(row.date.scrollWidth).toBeLessThanOrEqual(row.date.clientWidth);
		const edge = column.getBoundingClientRect();
		expect(row.revoke.right).toBeLessThanOrEqual(edge.right + 0.5);
		expect(row.revoke.left).toBeGreaterThanOrEqual(row.date.getBoundingClientRect().right);
	});

	it('tells apart links made on one day, and says the year of an older one', async () => {
		const column = inColumn(224, [
			{ id: 'b'.repeat(22), createdAt: at(11, 3, 13, 52) },
			{ id: 'c'.repeat(22), createdAt: at(11, 3, 9, 5) },
			{ id: 'd'.repeat(22), createdAt: at(11, 3, 13, 52, thisYear - 1) }
		]);
		await expect.poll(() => rows(column)).toHaveLength(3);
		const [later, earlier, lastYear] = rows(column);
		expect(later.shown).not.toBe(earlier.shown);
		expect(lastYear.shown).toContain(String(thisYear - 1));
		expect(lastYear.shown).not.toBe(later.shown);
		// Each still on one line, in full.
		for (const row of rows(column)) {
			expect(row.date.getBoundingClientRect().height).toBeLessThan(row.lineHeight * 1.5);
			expect(row.date.scrollWidth).toBeLessThanOrEqual(row.date.clientWidth);
		}
		// The whole of it, year and time, is there to hover.
		expect(lastYear.date.title).toContain(String(thisYear - 1));
		expect(later.date.title).toContain(String(thisYear));
	});

	it('cuts a date that is too long short rather than wrapping, and keeps Revoke in view', async () => {
		// Far narrower than the page ever is, so the date cannot fit whatever the locale.
		const column = inColumn(110, [{ id: ID, createdAt: at(8, 28, 22, 48) }]);
		await expect.poll(() => rows(column)).toHaveLength(1);
		const [row] = rows(column);
		expect(row.date.scrollWidth).toBeGreaterThan(row.date.clientWidth);
		expect(getComputedStyle(row.date).textOverflow).toBe('ellipsis');
		expect(row.date.getBoundingClientRect().height).toBeLessThan(row.lineHeight * 1.5);
		const edge = column.getBoundingClientRect();
		expect(row.revoke.right).toBeLessThanOrEqual(edge.right + 0.5);
		expect(row.revoke.left).toBeGreaterThanOrEqual(edge.left);
		expect(row.revoke.width).toBeGreaterThan(40);
		await expect.element(page.getByRole('button', { name: 'Revoke' })).toBeVisible();
	});

	it('fits on one line in the date formats of other places, at the sidebar’s real width', async () => {
		// The room the date has in the narrowest sidebar, measured from a real row; then the widest
		// date of this year, as each place writes it, in the row's own font.
		const column = inColumn(224, [{ id: ID, createdAt: at(8, 28, 22, 48) }]);
		await expect.poll(() => rows(column)).toHaveLength(1);
		const [row] = rows(column);
		const room = row.revoke.left - row.date.getBoundingClientRect().left - 8;
		const ruler = document.createElement('span');
		ruler.className = 'text-sm';
		ruler.style.cssText = 'position:absolute;white-space:nowrap;visibility:hidden';
		row.date.parentElement!.appendChild(ruler);
		const locales = [
			'en-US',
			'en-GB',
			'en-AU',
			'en-CA',
			'de-DE',
			'de-CH',
			'fr-FR',
			'fr-CA',
			'es-ES',
			'es-MX',
			'it-IT',
			'pt-BR',
			'pt-PT',
			'nl-NL',
			'sv-SE',
			'da-DK',
			'nb-NO',
			'fi-FI',
			'pl-PL',
			'cs-CZ',
			'hu-HU',
			'ro-RO',
			'el-GR',
			'tr-TR',
			'ru-RU',
			'uk-UA',
			'ja-JP',
			'ko-KR',
			'zh-CN',
			'zh-TW',
			'hi-IN',
			'id-ID',
			'vi-VN',
			'th-TH',
			'ar-EG',
			'he-IL'
		];
		// Every month, since abbreviations differ in length; a late day and hour for width.
		const tooWide: string[] = [];
		for (const locale of locales) {
			for (let month = 0; month < 12; month++) {
				for (const stamp of [at(month, 28, 22, 48), at(month, 28, 22, 48, thisYear - 1)]) {
					ruler.textContent = inviteLinkDate(stamp, Date.now(), locale);
					const width = ruler.getBoundingClientRect().width;
					if (width > room) tooWide.push(`${locale}: ${ruler.textContent} (${Math.round(width)})`);
				}
			}
		}
		ruler.remove();
		expect(room).toBeGreaterThan(100);
		expect(tooWide).toEqual([]);
	});

	it('stops showing a link it made once that link is revoked', async () => {
		render(InviteLinks, { rkey: '3kabc', links: [LINK] });
		await copyButton().click();
		await expect.element(page.getByRole('textbox', { name: 'Invite link' })).toBeVisible();
		await expect.element(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
		await page.getByRole('button', { name: 'Revoke' }).click();
		await expect
			.poll(() => page.getByRole('textbox', { name: 'Invite link' }).elements())
			.toHaveLength(0);
		// Nor does the button go on saying a link was copied that no longer works.
		expect(page.getByRole('button', { name: 'Link copied' }).elements()).toHaveLength(0);
		await expect.element(copyButton()).toBeVisible();
	});

	it('says when the links could not be read, rather than showing none', async () => {
		render(InviteLinks, { rkey: '3kabc', links: null });
		await expect
			.poll(() => textOf(page.getByRole('status')))
			.toContain("Your invite links couldn't be read just now.");
	});
});
