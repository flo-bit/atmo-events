// How group code tells failures apart. Reads, a person's own acts and a group's public records go
// through @atmo-dev/groups, whose one error is `GroupsError`; a picture uploaded as the group and
// the read of its declaration go through lib/spaces' XRPC, whose error is `XrpcError`. Each check
// here reads both.
import { isGroupsError, isRefusal } from '@atmo-dev/groups';
import {
	OAuthResponseError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError
} from '@atcute/oauth-node-client';
import { answerError, readXrpc, XrpcError, type XrpcHandle } from '#lib/spaces/server/xrpc.js';

export * from '#lib/spaces/server/xrpc.js';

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

/** A token request the server could not answer (a 5xx, or too many requests): an outage, which
 *  signing in again would not fix. The package reads its own calls so; this is for the session's
 *  requests made here, whose errors come from the OAuth library as they are. */
function isTokenOutage(e: unknown): boolean {
	const cause = e instanceof Error ? e.cause : undefined;
	return cause instanceof OAuthResponseError && (cause.status >= 500 || cause.status === 429);
}

/** The session was revoked or expired at the PDS, so only signing in again fixes it. */
export function isAuthRefused(e: unknown): boolean {
	if (isGroupsError(e, 'reauthorize')) return e.reason === undefined;
	return e instanceof XrpcError && e.status === 401;
}

/** Only linking again fixes these: the PDS refused the session, or it can no longer be refreshed.
 *  An outage at the group's PDS is not one of them. */
export function isLinkBroken(e: unknown): boolean {
	return (
		isAuthRefused(e) ||
		(e instanceof TokenRefreshError && !isTokenOutage(e)) ||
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
		return (e.kind === 'reauthorize' || e.kind === 'refused') && e.reason === 'no-permission';
	}
	return e instanceof XrpcError && e.status === 403 && ROLE_REFUSALS.has(e.error ?? '');
}

/** A space was refused to the session for some reason, its roles or not (`isRoleRefused`), the
 *  space not taking this site among them (`app-not-authorized`). */
export function isSpaceRefused(e: unknown): boolean {
	return isRefusal(e);
}

/** A host that has no such method, as the reference host's own `org.atgrp.internal.*` ones are
 *  not the spec's: XRPC's 501 `MethodNotImplemented`, or a 404 that names nothing else, bare as a
 *  router without the route sends it, or as `XRPCNotSupported`. The package has one word for it and
 *  for an outage (`unavailable`); here it is no failure, only a host that cannot say. */
export function hostLacksMethod(e: unknown): boolean {
	if (!isGroupsError(e) || e.source !== 'host') return false;
	if (e.status === 501 || e.error === 'MethodNotImplemented') return true;
	return e.status === 404 && (e.error === undefined || e.error === 'XRPCNotSupported');
}
