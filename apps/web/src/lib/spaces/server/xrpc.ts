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

/** The most read of an answer from a server that is not the caller's own, such as a group host:
 *  any answer it gives is small, and one past this would only hold the page up. */
export const ANSWER_LIMIT_BYTES = 1_000_000;

export class AnswerTooLarge extends Error {
	constructor(readonly limit: number) {
		super(`the answer is too large: over ${limit} bytes`);
		this.name = 'AnswerTooLarge';
	}
}

/** The body as text, read no further than `limit` bytes: past them, the rest is never read and
 *  `AnswerTooLarge` is thrown, as it is at once for a length said to be over it. */
async function textWithin(res: Response, limit: number): Promise<string> {
	const declared = Number(res.headers.get('content-length'));
	if (declared > limit) {
		await res.body?.cancel().catch(() => {});
		throw new AnswerTooLarge(limit);
	}
	if (!res.body) return '';
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let read = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		read += value.byteLength;
		if (read > limit) {
			await reader.cancel().catch(() => {});
			throw new AnswerTooLarge(limit);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(read);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function parsed(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** For a caller that acts on the answer itself. A body that is not JSON reads as empty. With
 *  `limit`, a body past that many bytes throws `AnswerTooLarge` rather than being read whole. */
export async function readXrpc(
	res: Response,
	{ limit }: { limit?: number } = {}
): Promise<XrpcAnswer> {
	const data =
		limit === undefined
			? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
			: parsed(await textWithin(res, limit));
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

/** Throws `XrpcError` on any answer but 2xx. */
export async function xrpc(
	handle: XrpcHandle,
	nsid: string,
	request: XrpcRequest
): Promise<Record<string, unknown>> {
	const res =
		'query' in request
			? await handle(`/xrpc/${nsid}?${new URLSearchParams(request.query)}`, { method: 'GET' })
			: await handle(`/xrpc/${nsid}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(request.body)
				});
	const answer = await readXrpc(res);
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
