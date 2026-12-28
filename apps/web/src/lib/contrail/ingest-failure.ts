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
// (a `CursorTooOld` error or its text on the position check, or an `OutdatedCursor` advisory on
// the stream). The name is a string literal in the class, so it holds across bundling and across
// two copies of the module. A bare 400 is never read as expiry.
const HISTORY_EXPIRED = 'JetstreamLiveHistoryExpiredError';

// Every other answer to the position check than "upgrade required" is thrown as a plain Error
// whose message starts with this text and the status. There is no class or field for it in
// 0.42.1, so the start of the message is the signal: the status, then nothing, or ": " and the
// response body, which is never read. ingest-failure.test.ts runs the installed Contrail and
// fails if this changes.
const PREFLIGHT_REJECTED = /^Jetstream live cursor preflight failed \((\d{3})\)(?:: |$)/;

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

const D1_OVERLOADED = /D1 DB is overloaded/i;

/** What `cron.failed` says about a failed phase. */
export type CronFailure = IngestFailure | { failure: 'd1-overload' };

/** The parts of a thrown value the categories are read from, each only if it is what it should be. */
type Readable = { name: string; message: string; retryable: boolean };

/**
 * Read a thrown value without trusting it. A phase can throw anything: a message that is not
 * text, a property that throws when read. None of that may reach the log or stop the tick.
 */
function read(error: unknown): Readable | null {
	try {
		if (!(error instanceof Error)) return null;
		const { name, message } = error;
		const retryable = typeof (error as { shouldRetry?: unknown }).shouldRetry === 'function';
		return typeof name === 'string' && typeof message === 'string'
			? { name, message, retryable }
			: null;
	} catch {
		return null;
	}
}

function ingestFailure({ name, message, retryable }: Readable): IngestFailure {
	if (name === HISTORY_EXPIRED) return { failure: 'history-expired' };

	const rejected = PREFLIGHT_REJECTED.exec(message);
	if (rejected) {
		const status = Number(rejected[1]);
		return status >= 100 && status <= 599
			? { failure: 'upstream-rejected', upstreamStatus: status }
			: { failure: 'upstream-rejected' };
	}

	if (SOCKET_ERRORS.has(name) || (retryable && SOCKET_MESSAGE.test(message))) {
		return { failure: 'connection' };
	}
	return { failure: 'other' };
}

/** Never throws. Anything it cannot read or does not recognise is `other`. */
export function classifyIngestFailure(error: unknown): IngestFailure {
	const readable = read(error);
	return readable ? ingestFailure(readable) : { failure: 'other' };
}

/**
 * The category of a failed cron phase. Never throws.
 *
 * A stream failure is named first. Its message carries text the stream service chose (a response
 * body, an advisory, a close reason), so D1's overload text is looked for only in a failure that
 * is not one: a drain also writes to the database, and the other phases do little else.
 */
export function classifyCronFailure(phase: string, error: unknown): CronFailure {
	const readable = read(error);
	if (!readable) return { failure: 'other' };
	if (phase === 'ingest') {
		const stream = ingestFailure(readable);
		if (stream.failure !== 'other') return stream;
	}
	return D1_OVERLOADED.test(readable.message) ? { failure: 'd1-overload' } : { failure: 'other' };
}
