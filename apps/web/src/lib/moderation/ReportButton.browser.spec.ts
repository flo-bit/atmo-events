import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import '../../app.css';
import ReportButton from './ReportButton.svelte';
import { beginReport, resumeReport } from './report-return';

const mocks = vi.hoisted(() => ({
	user: { did: 'did:plc:viewer', isLoggedIn: true },
	data: {
		reporting: undefined as
			| undefined
			| {
					mode: 'direct';
					scope: string;
					version: string;
					recipient: string;
					granted: boolean;
			  }
	},
	request: vi.fn(),
	send: vi.fn(),
	local: vi.fn(),
	show: vi.fn()
}));
vi.mock('#lib/atproto/auth.svelte.js', () => ({
	user: Object.defineProperty(mocks.user, 'reporting', { get: () => mocks.data.reporting })
}));
vi.mock('#lib/components/LoginModal.svelte', () => ({
	atProtoLoginModalState: { show: mocks.show }
}));
vi.mock('$app/navigation', () => ({ invalidateAll: vi.fn() }));
vi.mock('./reports.remote', () => ({ submitReport: mocks.local, sendGroupReport: mocks.send }));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.request }));

const account = { $type: 'com.atproto.admin.defs#repoRef', did: 'did:plc:someone' } as const;
const event = {
	$type: 'com.atproto.repo.strongRef',
	uri: 'at://did:plc:someone/community.lexicon.calendar.event/key',
	cid: 'first'
} as const;
const directReporting = {
	mode: 'direct' as const,
	version: 'v-direct',
	scope:
		'space:tools.atmo.moderation.intake?authority=did:plc:team&skey=self&collection=tools.atmo.moderation.appeal&collection=tools.atmo.moderation.report&action=create',
	recipient: '@mods.example',
	granted: true
};
const button = (name: string) => page.getByRole('button', { name, exact: true });
const original = location.href;
beforeEach(() => {
	mocks.user.isLoggedIn = true;
	mocks.data.reporting = { ...directReporting };
	mocks.send.mockResolvedValue('submitted');
});
afterEach(() => {
	history.replaceState(null, '', original);
	sessionStorage.removeItem('rsvp:report-return');
	vi.resetAllMocks();
});

it('keeps the signed-out email and sign-in paths', async () => {
	mocks.user.isLoggedIn = false;
	mocks.data.reporting = undefined;
	render(ReportButton, { subject: account });
	await button('Report').click();
	await expect.element(page.getByRole('link', { name: 'reports@atmo.social' })).toBeVisible();
	await button('Sign in').click();
	expect(mocks.show).toHaveBeenCalledOnce();
	expect(mocks.request).not.toHaveBeenCalled();
});

it('uses only the existing inbox when off', async () => {
	mocks.data.reporting = undefined;
	render(ReportButton, { subject: account });
	await button('Report').click();
	await button('Send report').click();
	expect(mocks.local).toHaveBeenCalledOnce();
	expect(mocks.send).not.toHaveBeenCalled();
});

it.each(['account', 'subject', 'cid', 'denied', 'partial', 'destination', 'expired'])(
	'discards a return on %s',
	async (change) => {
		const attempt = await beginReport(mocks.user.did, event, directReporting.version);
		const url = new URL(attempt.returnTo, location.origin);
		if (change === 'denied') url.search = '?error=auth_denied';
		if (change === 'partial') url.search = '?error=permissions_missing';
		if (change === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 700_000);
		history.replaceState(null, '', url);
		expect(
			await resumeReport(
				change === 'account' ? 'other' : mocks.user.did,
				change === 'subject' ? account : change === 'cid' ? { ...event, cid: 'second' } : event,
				change === 'destination' ? 'v2' : directReporting.version
			)
		).toBe(false);
		vi.restoreAllMocks();
		expect(await resumeReport(mocks.user.did, event, directReporting.version)).toBe(false);
	}
);

describe('Direct Space reporting mode', () => {
	it('only Continue can start authorization; navigation, opening and cancelling do not', async () => {
		mocks.data.reporting = { ...directReporting, granted: false };
		render(ReportButton, { subject: event });
		expect(mocks.request).not.toHaveBeenCalled();
		await button('Report').click();
		await expect.element(page.getByText('We need additional permissions')).toBeVisible();
		await button('Cancel').click();
		expect(mocks.request).not.toHaveBeenCalled();
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it('returns from consent to the form without automatically submitting', async () => {
		const attempt = await beginReport(mocks.user.did, event, directReporting.version);
		history.replaceState(null, '', attempt.returnTo);
		render(ReportButton, { subject: event });
		await expect.element(button('Send report')).toBeVisible();
		expect(mocks.request).not.toHaveBeenCalled();
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it('shows a stale destination error without fallback or automatic retry', async () => {
		mocks.send.mockResolvedValueOnce('changed');
		render(ReportButton, { subject: event });
		await button('Report').click();
		await button('Send report').click();
		await expect.element(page.getByText('Reporting has changed. Reload this page.')).toBeVisible();
		expect(mocks.send).toHaveBeenCalledOnce();
		expect(mocks.local).not.toHaveBeenCalled();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it('opens an approved form immediately and confirms submission, not delivery', async () => {
		mocks.data.reporting = { ...directReporting };
		mocks.send.mockResolvedValueOnce('submitted');
		render(ReportButton, { subject: event });
		await button('Report').click();
		await expect
			.element(
				page.getByText(
					'Your report is saved privately on your account provider for @mods.example to review.'
				)
			)
			.toBeVisible();
		await button('Send report').click();
		await expect
			.element(page.getByRole('status'))
			.toHaveTextContent(
				'Report submitted. Your account provider saved it for @mods.example. Delivery to the moderators happens in the background and is not confirmed here.'
			);
		expect(mocks.local).not.toHaveBeenCalled();
		expect(mocks.send).toHaveBeenCalledOnce();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it('rechecks missing permission only after another explicit confirmation', async () => {
		mocks.send.mockResolvedValueOnce('permission');
		render(ReportButton, { subject: account });
		await button('Report').click();
		await button('Send report').click();
		await expect.element(page.getByText('We need additional permissions')).toBeVisible();
		expect(mocks.request).not.toHaveBeenCalled();
		await button('Cancel').click();
		expect(mocks.send).toHaveBeenCalledOnce();
		expect(mocks.local).not.toHaveBeenCalled();
	});

	it('blocks double submission and never falls back to local inbox on uncertain PDS failure', async () => {
		mocks.data.reporting = { ...directReporting };
		mocks.send.mockResolvedValue('uncertain');
		render(ReportButton, { subject: event });
		await button('Report').click();
		await button('Send report').click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent(
				'Submission is uncertain. Your account provider may have saved the report. Check before sending another report, or report by email.'
			);
		await button('Send report').click();
		expect(mocks.send).toHaveBeenCalledOnce();
		expect(mocks.local).not.toHaveBeenCalled();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it('requests the space scope without RPC requirements and handles old-session history errors truthfully', async () => {
		mocks.data.reporting = { ...directReporting, granted: false };
		mocks.request.mockRejectedValueOnce(new Error('permission_history_unavailable'));
		render(ReportButton, { subject: account });
		await button('Report').click();
		await expect
			.element(
				page.getByText(
					'This app needs permission on your account provider to save private reports for @mods.example in your account. Continuing requests access without sending a report.'
				)
			)
			.toBeVisible();
		await button('Continue').click();
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent(
				'Your current sign-in cannot be updated for reporting. Sign in again to continue, or report by email.'
			);
		expect(mocks.request).toHaveBeenCalledExactlyOnceWith(directReporting.scope, {
			returnTo: expect.stringMatching(/#report-[\da-f-]+$/)
		});
		await button('Sign in again').click();
		expect(mocks.show).toHaveBeenCalledOnce();
	});

	it('reopens with a truthful alert when returning from a PDS that did not grant the space scope', async () => {
		mocks.data.reporting = { ...directReporting, granted: false };
		const attempt = await beginReport(mocks.user.did, event, directReporting.version);
		history.replaceState(null, '', attempt.returnTo);
		render(ReportButton, { subject: event });
		await expect
			.element(page.getByRole('alert'))
			.toHaveTextContent(
				'Your account provider did not grant full reporting permission. If access was limited, sign in again before requesting it or report by email.'
			);
		expect(mocks.send).not.toHaveBeenCalled();
	});
});
