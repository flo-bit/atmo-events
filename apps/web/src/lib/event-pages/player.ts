import { isHandle } from '@atcute/lexicons/syntax';
import { creatorAllowed, privateCreatorAllowed } from './creators';
import { pageScopes, publicRsvpScope } from './folder';
import type { PrivatePresentation } from './private';
import { coverPolicy } from './cover';
import { tileFetch } from './tile-fetch';
import { RSVP_COLLECTION } from '../private-events/ids';
import { invitationValue } from '../private-events/pictures';
import {
	acceptsAnswers,
	pinned,
	answerFor,
	type Answer,
	type AnswerState,
	type Counts,
	type PageRef,
	type Target,
	type TileWrite
} from './page';

// Compatibility boundary for the upcoming Kit release. Older players ignore atproto props,
// so they must never be mounted here, even on a host with the experiment enabled.
export async function publicHost(did: string, privateEvent = false, gallery = false) {
	if (privateEvent ? !privateCreatorAllowed(did) : !creatorAllowed(did)) return null;
	// Fixtures stay on loopback. Normal dev browsers can explicitly opt into the
	// same trusted service as production instead of the test harness's TLS origin.
	const fixture = import.meta.env.MODE === 'event-page-fixture';
	const local = import.meta.env.DEV || fixture;
	const standard = 'load.atmotiles.party';
	const loadDomain = local ? import.meta.env.VITE_EVENT_TILE_DOMAIN : standard;
	if (
		local &&
		!(typeof loadDomain === 'string' && /^load\.plus\.localhost:\d{1,5}$/.test(loadDomain)) &&
		(fixture || loadDomain !== standard)
	)
		return null;
	const options = {
		loadDomain,
		network: 'standard' as const,
		...(loadDomain === standard && { atFetch: tileFetch }),
		// One selected card plus a deliberate modal or export. Private cards are static.
		...(gallery && { maxRunning: privateEvent ? 1 : 2 })
	};
	const tiles = await import('@atmo-dev/kit/tiles');
	if (Reflect.get(tiles, 'TILE_ATPROTO_VERSION') !== 1) return null;
	if (privateEvent && Reflect.get(tiles, 'TILE_TRUSTED_EVENT_VERSION') !== 1) return null;
	return {
		loadDomain,
		mountTilePreview:
			'mountTilePreview' in tiles ? Reflect.get(tiles, 'mountTilePreview') : undefined,
		host: tiles.createTileHost(options),
		Player: tiles.TilePlayer,
		readySignal: Reflect.get(tiles, 'TILE_VIEWPORT_READY_VERSION') === 1,
		dataRequest: Reflect.get(tiles, 'TILE_DATA_REQUEST_VERSION') === 1,
		structuredConfirmation: Reflect.get(tiles, 'TILE_WRITE_CONFIRMATION_VERSION') === 1,
		trustedPublisher: Reflect.get(tiles, 'TILE_TRUSTED_PUBLISHER_VERSION') === 1
	};
}

export type EventContext = {
	event: PageRef;
	value: Record<string, unknown>;
	counts?: Counts;
	rsvp: AnswerState;
	rsvpRkey: string;
	account?: string;
	profile?: { did: string; handle: string } | null;
	structuredConfirmation?: boolean;
	space?: string;
	prompt?: (signal: AbortSignal) => Promise<'declined' | 'deferred'>;
};

// The only exception to strict isolation. Accept a projection, never a generic tile
// context. A link opener can request the native join UI, never a write or a read.
export function privateBridge(
	{ did, event, value, space, key, selection }: PrivatePresentation,
	viewer: { account: string; profile: EventContext['profile']; rsvp: AnswerState } | null,
	join: (signal: AbortSignal) => Promise<'deferred'>,
	save: Parameters<typeof bridge>[1],
	inviteId?: string
) {
	const publisher = pinned(selection, did)?.did;
	if (!publisher) throw new Error('Unsupported invitation publisher.');
	const policy = bridge(
		{
			event,
			value,
			space,
			rsvpRkey: key,
			rsvp: viewer?.rsvp ?? null,
			account: viewer?.account,
			profile: viewer?.profile,
			structuredConfirmation: true
		},
		save
	);
	return {
		...policy,
		...(viewer
			? coverPolicy(did, event, value, 'member')
			: inviteId
				? coverPolicy(did, event, value, { inviteId })
				: {}),
		network: 'standard' as const,
		trustedEventAuthor: did,
		...(publisher !== did && { trustedTilePublisher: publisher }),
		...(!viewer && acceptsAnswers(value) && { signIn: { scope: pageScopes[1], prompt: join } })
	};
}

export function bridge(
	context: EventContext,
	save: (status: Answer | null, signal: AbortSignal) => Promise<PageRef | void>
) {
	const { event, value, counts, rsvp, rsvpRkey, account, space } = context;
	// Never downgrade a Space record to standard, even if its Space parameter is missing.
	const network =
		space === undefined && event.uri.startsWith('at://')
			? ('standard' as const)
			: ('none' as const);
	if (network === 'none' && (!space || !event.uri.startsWith(`${space}/`))) {
		return { network, access: 'context' as const, params: {} };
	}
	const target: Target = { ...event, rkey: rsvpRkey, ...(space && { space }) };
	const params = {
		record: event.uri,
		cid: event.cid,
		value: invitationValue(value),
		...(space && { space }),
		rsvp,
		rsvpRkey,
		...(counts && { counts })
	};
	const eligible = acceptsAnswers(value);
	if (!account || !eligible) {
		return {
			network,
			access: 'context' as const,
			params,
			...(eligible &&
				!account &&
				network === 'standard' &&
				context.prompt && {
					signIn: { scope: publicRsvpScope, prompt: context.prompt }
				})
		};
	}
	// Only the signed-in profile can label the account. Never include it in tile params.
	const handle = context.profile?.did === account ? context.profile.handle : undefined;
	const accountHandle =
		handle && handle !== 'handle.invalid' && isHandle(handle) ? handle : undefined;
	const validate = (request: TileWrite) => answerFor(target, request, !!rsvp);
	return {
		network,
		access: 'write' as const,
		params,
		account,
		write: {
			collection: RSVP_COLLECTION,
			rkey: rsvpRkey,
			...(space && { space }),
			describe(request: TileWrite) {
				const answer = validate(request);
				if (answer === undefined) return null;
				const subject = typeof value.name === 'string' ? value.name : 'This event';
				const title =
					answer === null
						? 'Cancel your RSVP?'
						: answer === 'going'
							? 'Are you going?'
							: 'Interested in this event?';
				if (!context.structuredConfirmation) return `${title}\n${subject}`;
				return {
					title,
					subject,
					message: '',
					confirmLabel:
						answer === null ? 'Cancel RSVP' : answer === 'going' ? 'I’m going' : 'Interested',
					cancelLabel: answer === null ? 'Keep RSVP' : 'Not now',
					...(accountHandle && { accountHandle })
				};
			},
			async commit(request: TileWrite, signal: AbortSignal) {
				signal.throwIfAborted();
				const answer = validate(request);
				if (answer === undefined) throw new Error('Invalid RSVP.');
				return save(answer, signal);
			}
		}
	};
}
