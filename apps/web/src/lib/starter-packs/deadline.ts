type Scope = 'request' | 'source' | 'pack' | 'run';
export class PackTimeout extends Error {
	constructor(readonly scope: Scope) {
		super('Starter-pack time budget exceeded');
		this.name = 'TimeoutError';
	}
}

/** Cooperative cancellation: no detached Promise.race or writes after a timeout. */
export async function withDeadline<T>(
	scope: Scope,
	ms: number,
	parent: AbortSignal | undefined,
	run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
	const controller = new AbortController();
	const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
	const timer = setTimeout(() => controller.abort(new PackTimeout(scope)), ms);
	try {
		signal.throwIfAborted();
		const result = await run(signal);
		signal.throwIfAborted();
		return result;
	} catch (error) {
		// Fetch implementations may replace the supplied timeout reason with AbortError.
		signal.throwIfAborted();
		throw error;
	} finally {
		clearTimeout(timer);
		// Also stop sibling mention workers when one fails before the deadline.
		controller.abort();
	}
}
