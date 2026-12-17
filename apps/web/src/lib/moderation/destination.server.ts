import { env } from 'cloudflare:workers';
import { isDid, isHandle } from '@atcute/lexicons/syntax';
import { spaceUri } from '../spaces/uri';

export const method = 'tools.atmo.moderation.createReport';
export const INTAKE_SPACE_TYPE = 'tools.atmo.moderation.intake';
export const INTAKE_SKEY = 'self';
export const REPORT_COLLECTION = 'tools.atmo.moderation.report';
export const APPEAL_COLLECTION = 'tools.atmo.moderation.appeal';
/** Sorted to match @atproto/oauth-scopes canonical formatting on released PDSes. */
export const INTAKE_COLLECTIONS = [APPEAL_COLLECTION, REPORT_COLLECTION] as const;

type Settings = Pick<
	Cloudflare.Env,
	| 'REPORT_ORIGIN'
	| 'REPORT_GROUP'
	| 'REPORT_HANDLE'
	| 'REPORT_PREVIOUS_ORIGINS'
	| 'REPORT_PREVIOUS_GROUPS'
>;

export function directIntakeSpace(group: string) {
	return spaceUri(group, INTAKE_SPACE_TYPE, INTAKE_SKEY);
}

/** Exact minimal space create grant for one team's intake Space and collections. */
export function directIntakeScope(group: string) {
	return `space:${INTAKE_SPACE_TYPE}?authority=${group}&skey=${INTAKE_SKEY}&${INTAKE_COLLECTIONS.map((c) => `collection=${c}`).join('&')}&action=create`;
}

/** Accept only explicit create access to this team's intake, regardless of parameter order. */
export function holdsDirectReportGrant(
	grantedScope: string | readonly string[],
	group: string,
	collection?: typeof REPORT_COLLECTION | typeof APPEAL_COLLECTION
): boolean {
	const tokens =
		typeof grantedScope === 'string'
			? grantedScope.split(/\s+/).filter(Boolean)
			: grantedScope.flatMap((token) => token.split(/\s+/).filter(Boolean));
	const needed = collection ? [collection] : INTAKE_COLLECTIONS;
	for (const token of tokens) {
		if (!token.startsWith('space:')) continue;
		const q = token.indexOf('?');
		const spaceType = q === -1 ? token.slice(6) : token.slice(6, q);
		if (spaceType !== INTAKE_SPACE_TYPE || q === -1) continue;
		const params = new URLSearchParams(token.slice(q + 1));
		const collections = params.getAll('collection');
		if (
			params.size === collections.length + 3 &&
			params.get('authority') === group &&
			params.get('skey') === INTAKE_SKEY &&
			params.get('action') === 'create' &&
			collections.every((c) => c === REPORT_COLLECTION || c === APPEAL_COLLECTION) &&
			needed.every((c) => collections.includes(c))
		)
			return true;
	}
	return false;
}

function reportRpc(origin?: string) {
	if (!origin || !URL.canParse(origin)) return null;
	const url = new URL(origin);
	if (origin !== url.origin || url.protocol !== 'https:' || url.port || !isHandle(url.hostname))
		return null;
	return {
		scope: `rpc?aud=did:web:${url.hostname}%23atmo_mod&lxm=${method}`,
		capability: { type: 'rpc', aud: `did:web:${url.hostname}#atmo_mod`, lxm: method } as const
	};
}

/** Former hosts select only this method for grant conservation, never a request or destination.
 *  Former direct-intake groups stay declared in metadata so old sessions can still upgrade. */
export function reportPermissions(settings: Settings = env) {
	const current = destination(settings);
	const origins = [settings.REPORT_ORIGIN, ...(settings.REPORT_PREVIOUS_ORIGINS ?? '').split(',')];
	const selectors = new Set<string>();
	for (const origin of origins) {
		const rpc = reportRpc(origin?.trim());
		if (rpc) selectors.add(rpc.scope);
	}
	const scopes = new Set<string>();
	if (current && current !== 'invalid') scopes.add(current.scope);
	for (const entry of (settings.REPORT_PREVIOUS_GROUPS ?? '').split(',')) {
		const did = entry.trim();
		if (isDid(did)) scopes.add(directIntakeScope(did));
	}
	return {
		scope: [...scopes],
		replayGrantedRpc: [...selectors]
	};
}

/** Only an entirely unconfigured installation uses the local inbox.
 *  Setting REPORT_GROUP and REPORT_HANDLE without REPORT_ORIGIN enables direct Space intake. */
export function destination(settings: Settings = env) {
	const { REPORT_ORIGIN: origin, REPORT_GROUP: group, REPORT_HANDLE: recipient } = settings;
	if (!origin && !group && !recipient) return null;
	if (!isDid(group) || !recipient?.startsWith('@') || !isHandle(recipient.slice(1)))
		return 'invalid';
	if (!origin) {
		return {
			mode: 'direct' as const,
			group,
			recipient,
			space: directIntakeSpace(group),
			scope: directIntakeScope(group),
			// An equality guard for a stale page, never used to select a destination.
			version: JSON.stringify(['direct', group, recipient])
		};
	}
	const rpc = reportRpc(origin);
	if (!rpc) return 'invalid';
	return {
		mode: 'service' as const,
		origin,
		group,
		recipient,
		...rpc,
		version: JSON.stringify([origin, group, recipient])
	};
}
