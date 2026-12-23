/**
 * Why a scheduled Jetstream drain failed, as a fixed category for the cron log.
 *
 * Only what the installed Contrail (0.42.1) and its socket client reliably say is used. Nothing
 * from the error is passed on except an HTTP status code: messages can hold response bodies,
 * record addresses and stream positions.
 */
export type IngestFailure =
	/** The service said this stream position is older than what it still keeps. */
	| { failure: 'history-expired' }
	/** The service refused the position check before the stream opened, for another reason. */
	| { failure: 'upstream-rejected'; upstreamStatus?: number }
	/** The stream's socket could not be opened, was dropped, or went silent. */
	| { failure: 'connection' }
	| { failure: 'other' };

// Contrail throws its own class for expired history, and only when the service named the cause
// (a `CursorTooOld` error or its text). The name is a string literal in the class, so it holds
// across bundling and across two copies of the module. A bare 400 is never read as expiry.
const HISTORY_EXPIRED = 'JetstreamLiveHistoryExpiredError';

// Every other answer to the position check than "upgrade required" is thrown as a plain Error
// whose message starts with this text and the status. There is no class or field for it in
// 0.42.1, so the start of the message is the signal; whatever follows it is the response body
// and is never read. ingest-failure.test.ts runs the installed Contrail and fails if this changes.
const PREFLIGHT_REJECTED = /^Jetstream live cursor preflight failed \((\d{3})\)/;

// @atproto/ws-client, which the Jetstream client streams over. Its errors name themselves after
// their class, which a minifier may rename, so the fixed start of each message is accepted too,
// together with the `shouldRetry` method every one of them has. Buffer overflow and wrong frame
// type are left out: those are not the connection.
const SOCKET_ERRORS = new Set([
	'SocketError',
	'CloseError',
	'HeartbeatTimeoutError',
	'IdleTimeoutError'
]);
const SOCKET_MESSAGE =
	/^WebSocket (transport error$|closed \(\d+\)|heartbeat timed out$|idle timeout elapsed )/;

/** What `cron.failed` says about a failed phase. */
export type CronFailure = IngestFailure | { failure: 'd1-overload' };

export function classifyCronFailure(phase: string, error: unknown): CronFailure {
	return error instanceof Error && /D1 DB is overloaded/i.test(error.message)
		? { failure: 'd1-overload' }
		: phase === 'ingest'
			? classifyIngestFailure(error)
			: { failure: 'other' };
}

export function classifyIngestFailure(error: unknown): IngestFailure {
	if (!(error instanceof Error)) return { failure: 'other' };
	if (error.name === HISTORY_EXPIRED) return { failure: 'history-expired' };

	const rejected = PREFLIGHT_REJECTED.exec(error.message);
	if (rejected) {
		const status = Number(rejected[1]);
		return status >= 100 && status <= 599
			? { failure: 'upstream-rejected', upstreamStatus: status }
			: { failure: 'upstream-rejected' };
	}

	if (
		SOCKET_ERRORS.has(error.name) ||
		(typeof (error as { shouldRetry?: unknown }).shouldRetry === 'function' &&
			SOCKET_MESSAGE.test(error.message))
	) {
		return { failure: 'connection' };
	}
	return { failure: 'other' };
}
