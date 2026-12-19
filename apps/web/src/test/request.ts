import { AsyncLocalStorage } from 'node:async_hooks';

/** Test-only stand-in for SvelteKit's request context, which workerd carries the same way. */
const store = new AsyncLocalStorage<{ request: Request }>();

/** Runs `work` as one request: everything it starts, however late, sees that request. */
export const inRequest = <T>(work: () => T): T =>
	store.run({ request: new Request('https://atmo.test/') }, work);

/** What `getRequestEvent` of `$app/server` does: the running request's event, or a throw outside one. */
export function getRequestEvent() {
	const current = store.getStore();
	if (!current) throw new Error('getRequestEvent() outside a request');
	return current;
}
