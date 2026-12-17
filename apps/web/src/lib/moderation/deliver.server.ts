import { encode } from '@atcute/cbor';
import { CODEC_DCBOR, create, fromString, toString } from '@atcute/cid';
import { isDid, isRecordKey } from '@atcute/lexicons/syntax';
import type { ReportReasonType } from '@atmo-dev/contrail/moderation';
import { getAuth } from '#lib/atproto/server/oauth.js';
import { canReportSubject, type ReportSubject } from './reporting';
import {
	APPEAL_COLLECTION,
	REPORT_COLLECTION,
	destination,
	holdsDirectReportGrant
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
export async function deliver(locals: App.Locals, input: Input) {
	const target = destination();
	if (!target || target === 'invalid' || input.version !== target.version)
		return 'changed' as const;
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
	const rkey = crypto.randomUUID();
	const body = JSON.stringify({ space: target.space, repo: did, collection, record, rkey });
	if (new TextEncoder().encode(body).length > 16384) return 'invalid' as const;

	try {
		const snapshot = await getAuth().api.getPermissions();
		if (snapshot.did !== did) return 'session' as const;
		if (!holdsDirectReportGrant(snapshot.grantedScope, target.group)) return 'permission' as const;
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
			if (
				result?.uri === `${target.space}/${did}/${collection}/${rkey}` &&
				result.cid === toString(await create(CODEC_DCBOR, encode(record)))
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
				if (snapshot.did === did && !holdsDirectReportGrant(snapshot.grantedScope, target.group)) {
					return 'permission' as const;
				}
			} catch {
				/* session itself may have been revoked */
			}
			return 'revoked' as const;
		}
		if (response.status === 429 || (response.status === 400 && code === 'RateLimitExceeded'))
			return 'limited' as const;
		if (
			response.status === 501 ||
			(response.status === 400 && (code === 'MethodNotImplemented' || code === 'XRPCNotSupported'))
		)
			return 'unsupported' as const;
		if (response.status === 400 && INVALID_SPACE_ERRORS.has(code)) return 'invalid' as const;
		return 'uncertain' as const;
	} catch {
		return 'uncertain' as const;
	}
}
