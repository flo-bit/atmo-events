import { CODEC_DCBOR, fromString, toString } from '@atcute/cid';
import { isDid, isRecordKey } from '@atcute/lexicons/syntax';
import type { ReportReasonType } from '@atmo-dev/contrail/moderation';
import { hasCapability } from '@svelte-atproto/oauth/permissions';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { fetchOtherServer } from '#lib/spaces/server/other-servers.js';
import { canReportSubject, type ReportSubject } from './reporting';
import {
	APPEAL_COLLECTION,
	REPORT_COLLECTION,
	destination,
	holdsDirectReportGrant,
	method
} from './destination.server';

type Input = {
	viewer: string;
	version: string;
	subject: ReportSubject;
	reasonType: ReportReasonType;
	reason?: string;
};

function valid(subject: ReportSubject) {
	if ('did' in subject) return isDid(subject.did);
	const parts = /^at:\/\/([^/]+)\/community\.lexicon\.calendar\.event\/([^/]+)$/.exec(subject.uri);
	if (!parts || !isDid(parts[1]) || !isRecordKey(parts[2])) return false;
	try {
		const cid = fromString(subject.cid);
		return cid.codec === CODEC_DCBOR && toString(cid) === subject.cid;
	} catch {
		return false;
	}
}

function redirected(response: Response) {
	return (
		response.redirected ||
		response.type === 'opaqueredirect' ||
		(response.status >= 300 && response.status < 400)
	);
}

const AUTH_ERRORS = new Set([
	'ExpiredToken',
	'InvalidToken',
	'InsufficientScope',
	'ScopeMissing',
	'ScopeMissingError'
]);

const INVALID_SPACE_ERRORS = new Set([
	'InvalidRequest',
	'InvalidRecord',
	'InvalidSpaceUri',
	'RecordTooLarge'
]);

/** Direct Space intake: write a private report record in the reporter's own repo on their PDS.
 *  Never contacts Mod or falls back to the legacy reporting service. No retry after dispatch. */
async function deliverDirect(
	locals: App.Locals,
	target: Extract<Exclude<ReturnType<typeof destination>, null | 'invalid'>, { mode: 'direct' }>,
	input: Input
) {
	const { did, session, client } = locals;
	if (!did || !client || session?.did !== did || input.viewer !== did) return 'session' as const;
	const { subject, reasonType, reason } = input;
	if (!valid(subject) || !canReportSubject(subject, did) || (reason?.length ?? 0) > 2000)
		return 'invalid' as const;

	const collection =
		reasonType === 'com.atproto.moderation.defs#reasonAppeal'
			? APPEAL_COLLECTION
			: REPORT_COLLECTION;
	const record = {
		$type: collection,
		subject: 'did' in subject ? subject.did : subject.uri,
		...('cid' in subject ? { subjectCid: subject.cid } : {}),
		reasonType,
		...(reason !== undefined ? { reason } : {}),
		createdAt: new Date().toISOString()
	};
	const body = JSON.stringify({ space: target.space, repo: did, collection, record });
	if (new TextEncoder().encode(body).length > 16384) return 'invalid' as const;

	try {
		const snapshot = await getAuth().api.getPermissions();
		if (snapshot.did !== did) return 'session' as const;
		if (!holdsDirectReportGrant(snapshot.grantedScope, target.group, collection))
			return 'permission' as const;
	} catch {
		return 'unavailable' as const;
	}

	try {
		const response = await client.handler('/xrpc/com.atproto.space.createRecord', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			redirect: 'manual',
			signal: AbortSignal.timeout(8000)
		});
		if (redirected(response)) return 'uncertain' as const;
		const result = (await response.json().catch(() => null)) as {
			uri?: unknown;
			cid?: unknown;
			error?: unknown;
		} | null;
		if (response.ok) {
			const prefix = `${target.space}/${did}/${collection}/`;
			if (
				typeof result?.uri === 'string' &&
				result.uri.startsWith(prefix) &&
				isRecordKey(result.uri.slice(prefix.length)) &&
				typeof result?.cid === 'string' &&
				result.cid.length <= 256 &&
				fromString(result.cid).codec === CODEC_DCBOR &&
				toString(fromString(result.cid)) === result.cid
			) {
				return 'submitted' as const;
			}
			return 'uncertain' as const;
		}
		const code = typeof result?.error === 'string' ? result.error : '';
		if (
			response.status === 401 ||
			response.status === 403 ||
			(response.status === 400 && AUTH_ERRORS.has(code))
		) {
			try {
				const snapshot = await getAuth().api.getPermissions({ refresh: true });
				if (
					snapshot.did === did &&
					!holdsDirectReportGrant(snapshot.grantedScope, target.group, collection)
				) {
					return 'permission' as const;
				}
			} catch {
				/* session itself may have been revoked */
			}
			return 'revoked' as const;
		}
		if (response.status === 429 || code === 'RateLimitExceeded') return 'limited' as const;
		if (response.status === 501 || code === 'MethodNotImplemented' || code === 'XRPCNotSupported')
			return 'unsupported' as const;
		if (response.status === 400 && INVALID_SPACE_ERRORS.has(code)) return 'invalid' as const;
		return 'uncertain' as const;
	} catch {
		return 'uncertain' as const;
	}
}

/** Server-only moderation report delivery. Direct mode writes straight to the reporter's PDS
 *  into the team's intake Space; legacy service mode sends to a pinned Mod origin. Return only
 *  known outcomes, never service messages, tokens, receipts or drafts. No retry after dispatch. */
export async function deliver(locals: App.Locals, input: Input) {
	const target = destination();
	if (!target || target === 'invalid' || input.version !== target.version) return 'changed';
	if (target.mode === 'direct') return deliverDirect(locals, target, input);
	const { did, session, client } = locals;
	if (!did || !client || session?.did !== did || input.viewer !== did) return 'session';
	const { subject, reasonType, reason } = input;
	if (!valid(subject) || !canReportSubject(subject, did) || (reason?.length ?? 0) > 2000)
		return 'invalid';
	const body = JSON.stringify({ group: target.group, subject, reasonType, reason });
	if (new TextEncoder().encode(body).length > 16384) return 'invalid';
	let token: string;
	try {
		if (!(await getAuth().api.can(target.capability))) return 'permission';
		const params = new URLSearchParams({ aud: target.capability.aud, lxm: method });
		const response = await client.handler(`/xrpc/com.atproto.server.getServiceAuth?${params}`, {
			method: 'GET',
			redirect: 'manual',
			signal: AbortSignal.timeout(8000)
		});
		if (redirected(response)) return 'unavailable';
		const auth = (await response.json().catch(() => null)) as {
			token?: unknown;
			error?: string;
		} | null;
		if (
			response.status === 401 ||
			response.status === 403 ||
			(response.status === 400 &&
				(auth?.error === 'ExpiredToken' || auth?.error === 'InvalidToken'))
		) {
			// requestPermissions short-circuits on a cached grant. Refresh before offering the
			// upgrade; if the PDS still advertises it, ask for a fresh sign-in instead.
			try {
				const snapshot = await getAuth().api.getPermissions({ refresh: true });
				if (snapshot.did === did && !hasCapability(snapshot.grantedScope, target.capability))
					return 'permission';
			} catch {
				/* the session itself may have been revoked */
			}
			return 'revoked';
		}
		if (!response.ok || typeof auth?.token !== 'string' || !auth.token) return 'unavailable';
		token = auth.token;
	} catch {
		return 'unavailable';
	}

	try {
		const response = await fetchOtherServer(new URL(`/xrpc/${method}`, target.origin), {
			method: 'POST',
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body
		});
		if (redirected(response)) return 'uncertain';
		const result = (await response.json()) as { receipt?: unknown; error?: string };
		if (response.ok)
			return typeof result.receipt === 'string' && result.receipt ? 'sent' : 'uncertain';
		switch (result.error) {
			case 'RateLimitExceeded':
				return 'limited';
			case 'InvalidRequest':
			case 'PayloadTooLarge':
				return 'invalid';
			case 'AuthenticationRequired':
			case 'UnsupportedMediaType':
			case 'UnknownGroup':
			case 'ServiceUnavailable':
				return 'unavailable';
			default:
				return 'uncertain';
		}
	} catch {
		return 'uncertain';
	}
}
