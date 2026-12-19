import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	getBotHandle: vi.fn(),
	getServerClient: vi.fn(),
	findEventLink: vi.fn(),
	resolveActorDid: vi.fn(),
	loadEvent: vi.fn(),
	rsvpOnBehalf: vi.fn(),
	likePost: vi.fn(),
	replyToPost: vi.fn(),
	recordOutcome: vi.fn()
}));
vi.mock('#lib/contrail/index.js', () => ({ getServerClient: mocks.getServerClient }));
vi.mock('./session', () => ({ getBotHandle: mocks.getBotHandle }));
vi.mock('./resolve-event', () => ({
	findEventLink: mocks.findEventLink,
	resolveActorDid: mocks.resolveActorDid,
	loadEvent: mocks.loadEvent
}));
vi.mock('./rsvp', () => ({ rsvpOnBehalf: mocks.rsvpOnBehalf }));
vi.mock('./actions', () => ({ likePost: mocks.likePost, replyToPost: mocks.replyToPost }));
vi.mock('./db', () => ({
	ensureBotSchema: vi.fn(),
	getProcessed: vi.fn(async () => new Set()),
	recordOutcome: mocks.recordOutcome,
	repliedNoEventRecently: vi.fn(async () => false),
	repliedNoTokenRecently: vi.fn(async () => false)
}));
import { processBotMentions } from './process-mentions';
import { REPLIES } from './config';
import { getProcessed } from './db';

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getBotHandle.mockResolvedValue({
		did: 'did:plc:bot',
		flush: vi.fn(),
		client: {
			get: vi.fn(async () => ({
				ok: true,
				data: {
					notifications: [
						{
							uri: 'at://mention',
							cid: 'mention-cid',
							reason: 'mention',
							author: { did: 'did:plc:attendee' },
							record: { text: '@going.atmo.rsvp' }
						}
					]
				}
			}))
		}
	});
	mocks.findEventLink.mockResolvedValue({ actor: 'host.example', rkey: 'event' });
	mocks.resolveActorDid.mockResolvedValue('did:plc:host');
	mocks.rsvpOnBehalf.mockResolvedValue('ok');
});

describe('reply bot RSVP requests', () => {
	it.each([false, true])(
		'does not RSVP or like when rsvpExpected=false (external: %s)',
		async (externalOnly) => {
			mocks.loadEvent.mockResolvedValue({
				uri: 'at://event',
				cid: 'event-cid',
				rsvpExpected: false,
				externalOnly,
				externalRsvpUrl: 'https://example.com/event'
			});
			await processBotMentions({} as Cloudflare.Env, {} as D1Database);
			expect(mocks.rsvpOnBehalf).not.toHaveBeenCalled();
			expect(mocks.likePost).not.toHaveBeenCalled();
			expect(mocks.replyToPost).toHaveBeenCalledWith(
				expect.anything(),
				'did:plc:bot',
				expect.objectContaining({
					text: REPLIES.notExpected
				})
			);
			expect(mocks.recordOutcome).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					outcome: 'replied_not_expected',
					eventUri: 'at://event'
				})
			);
		}
	);

	it.each([undefined, true])('keeps bot RSVPs for rsvpExpected=%s', async (rsvpExpected) => {
		mocks.loadEvent.mockResolvedValue({
			uri: 'at://event',
			cid: 'event-cid',
			rsvpExpected,
			externalOnly: false,
			externalRsvpUrl: null
		});
		await processBotMentions({} as Cloudflare.Env, {} as D1Database);
		expect(mocks.rsvpOnBehalf).toHaveBeenCalledOnce();
		expect(mocks.likePost).toHaveBeenCalledOnce();
		expect(mocks.replyToPost).not.toHaveBeenCalled();
	});
});

describe('the bot’s share of a tick', () => {
	const mention = (n: number) => ({
		uri: `at://mention/${n}`,
		cid: `cid-${n}`,
		reason: 'mention',
		author: { did: `did:plc:attendee${n}` },
		record: { text: '@going.atmo.rsvp' }
	});
	const going = { uri: 'at://event', cid: 'event-cid', externalOnly: false, externalRsvpUrl: null };

	function threeMentions() {
		mocks.getBotHandle.mockResolvedValue({
			did: 'did:plc:bot',
			flush: vi.fn(),
			client: {
				get: vi.fn(async () => ({
					ok: true,
					data: { notifications: [mention(1), mention(2), mention(3)] }
				}))
			}
		});
		mocks.loadEvent.mockResolvedValue(going);
	}

	it('starts no further mention once its time is up, and leaves the rest for the next tick', async () => {
		vi.useFakeTimers({ now: 0 });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			threeMentions();
			// The first mention's author has a server that takes its time.
			mocks.rsvpOnBehalf.mockImplementationOnce(async () => {
				vi.setSystemTime(25_000);
				return 'ok';
			});
			await processBotMentions({} as Cloudflare.Env, {} as D1Database);
			expect(mocks.rsvpOnBehalf).toHaveBeenCalledOnce();
			// Only the one that was handled is recorded: the others are still to do.
			expect(mocks.recordOutcome.mock.calls.map(([, row]) => row.notifUri)).toEqual([
				'at://mention/1'
			]);
			// And the log names no one.
			expect(warn).toHaveBeenCalledOnce();
			expect(warn.mock.calls.flat().join(' ')).not.toMatch(/did:|at:\/\//);
		} finally {
			warn.mockRestore();
			vi.useRealTimers();
		}
	});

	it('starts with a different mention each minute, so one slow mention cannot keep the others waiting for good', async () => {
		vi.useFakeTimers({ now: 0 });
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const firsts: string[] = [];
			for (const minute of [0, 1, 2, 3]) {
				threeMentions();
				mocks.recordOutcome.mockClear();
				vi.setSystemTime(minute * 60_000);
				// With no time at all, only the first of the tick is handled.
				await processBotMentions({} as Cloudflare.Env, {} as D1Database, 0);
				firsts.push(mocks.recordOutcome.mock.calls[0][1].notifUri);
			}
			expect(firsts).toEqual([
				'at://mention/1',
				'at://mention/2',
				'at://mention/3',
				'at://mention/1'
			]);
		} finally {
			vi.restoreAllMocks();
			vi.useRealTimers();
		}
	});

	it('does not repeat a reply on a later tick after its outcome was saved', async () => {
		mocks.loadEvent.mockResolvedValue({ ...going, rsvpExpected: false });
		await processBotMentions({} as Cloudflare.Env, {} as D1Database);
		const [receipt] = mocks.recordOutcome.mock.calls;
		vi.mocked(getProcessed).mockResolvedValueOnce(new Set([receipt[1].notifUri]));
		await processBotMentions({} as Cloudflare.Env, {} as D1Database);
		expect(mocks.replyToPost).toHaveBeenCalledOnce();
		expect(mocks.recordOutcome).toHaveBeenCalledOnce();
	});

	it('handles them all when there is time', async () => {
		threeMentions();
		await processBotMentions({} as Cloudflare.Env, {} as D1Database);
		expect(mocks.rsvpOnBehalf).toHaveBeenCalledTimes(3);
	});

	it('always gets one mention done, however long the tick took to get to it', async () => {
		threeMentions();
		await processBotMentions({} as Cloudflare.Env, {} as D1Database, 0);
		expect(mocks.rsvpOnBehalf).toHaveBeenCalledOnce();
	});

	it('still saves the bot’s own session when it stops early', async () => {
		threeMentions();
		const bot = await mocks.getBotHandle();
		mocks.getBotHandle.mockResolvedValue(bot);
		await processBotMentions({} as Cloudflare.Env, {} as D1Database, 0);
		expect(bot.flush).toHaveBeenCalledOnce();
	});
});
