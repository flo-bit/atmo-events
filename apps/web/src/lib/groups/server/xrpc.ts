// How group code tells failures apart. Reads and a person's own acts go through @atmo-dev/groups,
// whose one error is `GroupsError`; writes to a group's public repo as the group go through
// lib/spaces' XRPC, whose error is `XrpcError`. Each check here reads both.
import { describeError, isGroupsError, isRefusal } from '@atmo-dev/groups';
import {
	OAuthResponseError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError
} from '@atcute/oauth-node-client';
import {
	answerError,
	errorKind as xrpcErrorKind,
	readXrpc,
	XrpcError,
	type XrpcHandle
} from '#lib/spaces/server/xrpc.js';

export * from '#lib/spaces/server/xrpc.js';

/** A failure as a log line may give it: never a server's message. */
export function errorKind(e: unknown): string {
	return isGroupsError(e) ? describeError(e) : xrpcErrorKind(e);
}

/** Throws `XrpcError` on any answer but 2xx. */
export async function xrpcBlob(
	handle: XrpcHandle,
	nsid: string,
	blob: Blob
): Promise<Record<string, unknown>> {
	const res = await handle(`/xrpc/${nsid}`, {
		method: 'POST',
		headers: { 'content-type': blob.type },
		body: blob
	});
	const answer = await readXrpc(res);
	if (answer.ok) return answer.data;
	throw answerError(nsid, answer);
}

/** A space that does not take this site, which approving again would not change. */
const APP_REFUSED = 'AppNotAuthorized';

/** The package reads every failed token request as "sign in again". One the server could not
 *  answer (a 5xx, or too many requests) is an outage, which signing in again would not fix. */
function isTokenOutage(e: unknown): boolean {
	const cause = e instanceof Error ? e.cause : undefined;
	return cause instanceof OAuthResponseError && (cause.status >= 500 || cause.status === 429);
}

/** The session was revoked or expired at the PDS, so only signing in again fixes it. */
export function isAuthRefused(e: unknown): boolean {
	if (isGroupsError(e, 'reauthorize')) return e.reason === undefined && !isTokenOutage(e);
	return e instanceof XrpcError && e.status === 401;
}

/** Only linking again fixes these: the PDS refused the session, or it can no longer be refreshed.
 *  An outage at the group's PDS is not one of them. */
export function isLinkBroken(e: unknown): boolean {
	return (
		isAuthRefused(e) ||
		e instanceof TokenRefreshError ||
		e instanceof TokenRevokedError ||
		e instanceof TokenInvalidError
	);
}

// `ScopeMissingError` is the reference PDS's name for a scope the session lacks. A group host
// says `ScopeMissing`, and `NotAuthorized` from its space methods: its own names, not the spec's.
const ROLE_REFUSALS = new Set(['ScopeMissingError', 'ScopeMissing', 'Forbidden', 'NotAuthorized']);

/** The session is sound, but the person's roles no longer allow the call, or no longer let it
 *  read a space: the scope is missing, no credential is given for it, or the one it bought was
 *  revoked. */
export function isRoleRefused(e: unknown): boolean {
	if (isGroupsError(e)) {
		if (e.error === APP_REFUSED) return false;
		return (e.kind === 'reauthorize' || e.kind === 'refused') && e.reason === 'no-permission';
	}
	return e instanceof XrpcError && e.status === 403 && ROLE_REFUSALS.has(e.error ?? '');
}

/** A space was refused to the session for some reason, its roles or not: see `isRoleRefused`. */
export function isSpaceRefused(e: unknown): boolean {
	return isRefusal(e) || (isGroupsError(e, 'reauthorize') && e.error === APP_REFUSED);
}
