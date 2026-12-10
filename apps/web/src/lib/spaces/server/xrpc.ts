// One way to send an XRPC call and read its answer. A PDS's error message is
// never kept, since it can carry what a user typed: callers match on the error's name.

export type XrpcHandle = (pathname: string, init: RequestInit) => Promise<Response>;

type XrpcRequest = { body: Record<string, unknown> } | { query: Record<string, string> };

export class XrpcError extends Error {
	constructor(
		readonly nsid: string,
		readonly status: number,
		/** The protocol's error name, such as `RecordNotFound`; null when the body had none. */
		readonly error: string | null
	) {
		super(`${nsid} failed: ${status}${error ? ` ${error}` : ''}`);
		this.name = 'XrpcError';
	}
}

const WORD = /^\w{1,64}$/;

/** A failure as a log gives it: its kind, and for a call its name, status and the protocol's error
 *  name. Never a message, which can hold a DID, a space, a key or what someone typed. */
export function errorKind(e: unknown): string {
	if (e instanceof XrpcError) {
		return `${e.nsid} ${e.status}${e.error && WORD.test(e.error) ? ` ${e.error}` : ''}`;
	}
	return e instanceof Error && WORD.test(e.name) ? e.name : 'unknown';
}

type XrpcAnswer =
	| { ok: true; status: number; data: Record<string, unknown> }
	| { ok: false; status: number; error: string | null };

/** The body, or null past `limit` bytes, read no further than that. */
export async function readUpTo(
	res: Response,
	limit: number
): Promise<Uint8Array<ArrayBuffer> | null> {
	if (Number(res.headers.get('content-length')) > limit) {
		await res.body?.cancel();
		return null;
	}
	if (!res.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of res.body) {
		length += chunk.byteLength;
		if (length > limit) {
			await res.body.cancel().catch(() => {});
			return null;
		}
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

/** An answer longer than a caller said it would read. */
export class XrpcTooLong extends Error {
	constructor(readonly nsid: string) {
		super(`${nsid} answered with more than was asked for`);
		this.name = 'XrpcTooLong';
	}
}

/** The most read of an answer from a server that is not the caller's own, such as a group host:
 *  any answer it gives is small, and one past this would only hold the page up. */
export const ANSWER_LIMIT_BYTES = 1_000_000;

export class AnswerTooLarge extends Error {
	constructor(readonly limit: number) {
		super(`the answer is too large: over ${limit} bytes`);
		this.name = 'AnswerTooLarge';
	}
}

/** For a caller that acts on the answer itself. A body that is not JSON reads as empty. With
 *  `maxBytes`, no more than that is read, and a longer body reads as null rather than as empty,
 *  which would pass for an answer. With `limit`, a longer body throws `AnswerTooLarge` instead. */
export async function readXrpc(res: Response): Promise<XrpcAnswer>;
export async function readXrpc(res: Response, maxBytes: number): Promise<XrpcAnswer | null>;
export async function readXrpc(res: Response, options: { limit?: number }): Promise<XrpcAnswer>;
export async function readXrpc(
	res: Response,
	bound?: number | { limit?: number }
): Promise<XrpcAnswer | null> {
	const maxBytes = typeof bound === 'object' ? bound.limit : bound;
	let data: Record<string, unknown> | null;
	if (maxBytes === undefined) {
		data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	} else {
		const bytes = await readUpTo(res, maxBytes);
		if (!bytes) {
			if (typeof bound === 'object') throw new AnswerTooLarge(maxBytes);
			return null;
		}
		try {
			data = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
		} catch {
			data = null;
		}
		if (typeof data !== 'object') data = null;
	}
	if (res.ok) return { ok: true, status: res.status, data: data ?? {} };
	return {
		ok: false,
		status: res.status,
		error: typeof data?.error === 'string' ? data.error : null
	};
}

export function answerError(nsid: string, answer: { status: number; error: string | null }) {
	return new XrpcError(nsid, answer.status, answer.error);
}

/** Throws `XrpcError` on any answer but 2xx. With `maxBytes`, for a server that is not to be
 *  trusted with this Worker's memory, no more of an answer is read, and a longer one throws
 *  `XrpcTooLong`. */
export async function xrpc(
	handle: XrpcHandle,
	nsid: string,
	request: XrpcRequest,
	{ maxBytes }: { maxBytes?: number } = {}
): Promise<Record<string, unknown>> {
	const res =
		'query' in request
			? await handle(`/xrpc/${nsid}?${new URLSearchParams(request.query)}`, { method: 'GET' })
			: await handle(`/xrpc/${nsid}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(request.body)
				});
	const answer = maxBytes === undefined ? await readXrpc(res) : await readXrpc(res, maxBytes);
	if (!answer) throw new XrpcTooLong(nsid);
	if (answer.ok) return answer.data;
	throw answerError(nsid, answer);
}

/** `isRecordNotFound` for an answer not yet thrown. */
export function answerIsRecordNotFound(answer: XrpcAnswer): boolean {
	return !answer.ok && answer.status === 400 && answer.error === 'RecordNotFound';
}

/** The only answer that proves a record absent; a 5xx is not "absent". */
export function isRecordNotFound(e: unknown): boolean {
	return e instanceof XrpcError && e.status === 400 && e.error === 'RecordNotFound';
}
