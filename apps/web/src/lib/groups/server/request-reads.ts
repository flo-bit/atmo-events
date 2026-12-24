import { getRequestEvent } from '$app/server';
import { coalescingReads } from './coalesce';

/** The request being served, as something that lives as long as it does and is no other's: its
 *  `Request`. Undefined outside a request (a test, a scheduled job), where nothing is shared. */
export function currentRequest(): object | undefined {
	try {
		const event = getRequestEvent();
		return event.request ?? event;
	} catch {
		return undefined;
	}
}

/** `db`, with the reads this request starts in one turn sent as one query. Outside a request,
 *  `db` itself: reads there are sent one by one, which costs more but joins nothing to anything. */
export function readsOfThisRequest<T extends object>(db: T): T {
	const request = currentRequest();
	return request ? coalescingReads(db, request) : db;
}
