import { creatorAllowed } from './creators';
import { RSVP_COLLECTION } from '../private-events/ids';
import {
	acceptsAnswers,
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
export async function restrictedHost(did: string) {
	const loadDomain = import.meta.env.VITE_EVENT_TILE_DOMAIN;
	if (
		!creatorAllowed(did) ||
		typeof loadDomain !== 'string' ||
		!/^load\.[a-z0-9.-]+\.[a-z0-9-]+(?::\d+)?$/.test(loadDomain)
	)
		return null;
	const options = { loadDomain, network: 'restricted' as const };
	const tiles = await import('@atmo-dev/kit/tiles');
	if (Reflect.get(tiles, 'TILE_ATPROTO_VERSION') !== 1) return null;
	return { host: tiles.createTileHost(options), Player: tiles.TilePlayer };
}

export type EventContext = {
	event: PageRef;
	value: Record<string, unknown>;
	counts?: Counts;
	rsvp: AnswerState;
	rsvpRkey: string;
	account?: string;
	space?: string;
};

export function bridge(
	context: EventContext,
	save: (status: Answer | null, signal: AbortSignal) => Promise<PageRef | void>
) {
	const { event, value, counts, rsvp, rsvpRkey, account, space } = context;
	const target: Target = { ...event, rkey: rsvpRkey, ...(space && { space }) };
	const params = {
		record: event.uri,
		cid: event.cid,
		value,
		...(space && { space }),
		rsvp,
		rsvpRkey,
		...(counts && { counts })
	};
	const network = space ? ('none' as const) : ('restricted' as const);
	if (!account || !acceptsAnswers(value)) return { network, access: 'context' as const, params };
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
				const action =
					answer === null
						? 'Cancel your RSVP'
						: `RSVP ${answer === 'going' ? 'Going' : 'Interested'}`;
				return `${action} for ${value.name} (${space ? 'private' : 'public'})?`;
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
