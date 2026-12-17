import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	locals: { did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb' },
	setHeaders: vi.fn(() => {
		throw new Error('Cannot set headers in a remote function');
	}),
	submit: vi.fn(),
	list: vi.fn(),
	resolve: vi.fn(),
	hide: vi.fn(),
	undo: vi.fn()
}));
vi.mock('$app/server', () => ({
	command: (_schema: unknown, handler: (...args: unknown[]) => unknown) =>
		Object.assign(handler, { __: { type: 'command' } }),
	getRequestEvent: () => ({
		locals: mocks.locals,
		setHeaders: mocks.setHeaders,
		url: new URL('http://127.0.0.1:5454')
	})
}));
vi.mock('./operations', () => ({
	submitForSession: mocks.submit,
	listForSession: mocks.list,
	resolveForSession: mocks.resolve,
	hideForSession: mocks.hide,
	undoForSession: mocks.undo
}));

import {
	submitReport,
	sendGroupReport,
	loadReports,
	resolveReport,
	hideSubject,
	undoAction
} from './reports.remote';

beforeEach(() => vi.clearAllMocks());

describe('report remote commands', () => {
	it('submits with session locals without calling the forbidden setHeaders API', async () => {
		const input = {
			subject: { $type: 'com.atproto.admin.defs#repoRef' as const, did: mocks.locals.did },
			reasonType: 'com.atproto.moderation.defs#reasonSpam' as const
		};
		mocks.submit.mockResolvedValue({ id: 1 });
		await expect(submitReport(input)).resolves.toEqual({ id: 1 });
		expect(mocks.submit).toHaveBeenCalledWith(mocks.locals, input);
		expect(mocks.setHeaders).not.toHaveBeenCalled();
	});

	it('blocks stale legacy submissions even for incomplete operator settings', async () => {
		env.REPORT_ORIGIN = 'https://mod.example.com';
		try {
			expect(() =>
				submitReport({
					subject: { $type: 'com.atproto.admin.defs#repoRef', did: mocks.locals.did },
					reasonType: 'com.atproto.moderation.defs#reasonSpam'
				})
			).toThrow();
			expect(mocks.submit).not.toHaveBeenCalled();
		} finally {
			delete env.REPORT_ORIGIN;
		}
	});

	it('never dispatches to live intake from a local preview inheriting production settings', async () => {
		Object.assign(env, {
			REPORT_ORIGIN: 'https://mod.atmo.works',
			REPORT_GROUP: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
			REPORT_HANDLE: '@mods.example'
		});
		try {
			expect(
				await sendGroupReport({
					viewer: mocks.locals.did,
					version: 'test',
					subject: { $type: 'com.atproto.admin.defs#repoRef', did: mocks.locals.did },
					reasonType: 'com.atproto.moderation.defs#reasonSpam'
				})
			).toBe('unavailable');
			delete env.REPORT_ORIGIN;
			env.REPORT_GROUP = 'did:plc:yk5bfk7xzezvcoyfr36wv2r3';
			expect(
				await sendGroupReport({
					viewer: mocks.locals.did,
					version: 'test',
					subject: { $type: 'com.atproto.admin.defs#repoRef', did: mocks.locals.did },
					reasonType: 'com.atproto.moderation.defs#reasonSpam'
				})
			).toBe('unavailable');
			expect(mocks.submit).not.toHaveBeenCalled();
		} finally {
			delete env.REPORT_ORIGIN;
			delete env.REPORT_GROUP;
			delete env.REPORT_HANDLE;
		}
	});

	it('also leaves headers alone for inbox commands', async () => {
		await loadReports({ status: 'open' });
		await resolveReport({ id: 1 });
		await hideSubject({ id: 1 });
		await undoAction({ uri: 'at://did:plc:test/tools.atmo.moderation.action/one' });
		expect(mocks.list).toHaveBeenCalledWith(mocks.locals, { status: 'open' });
		expect(mocks.resolve).toHaveBeenCalledWith(mocks.locals, { id: 1 });
		expect(mocks.hide).toHaveBeenCalledWith(mocks.locals, { id: 1 });
		expect(mocks.undo).toHaveBeenCalledWith(
			mocks.locals,
			'at://did:plc:test/tools.atmo.moderation.action/one'
		);
		expect(mocks.setHeaders).not.toHaveBeenCalled();
	});
});
