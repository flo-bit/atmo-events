import { hasExactScope } from '@svelte-atproto/oauth/permissions';
import { env } from 'cloudflare:workers';
import { isDid, isHandle } from '@atcute/lexicons/syntax';
import { spaceUri } from '../spaces/uri';

const method = 'tools.atmo.moderation.createReport';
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
	group: string
): boolean {
	return hasExactScope(grantedScope, directIntakeScope(group));
}

function reportRpc(origin?: string) {
	if (!origin || !URL.canParse(origin)) return null;
	const url = new URL(origin);
	if (origin !== url.origin || url.protocol !== 'https:' || url.port || !isHandle(url.hostname))
		return null;
	return `rpc?aud=did:web:${url.hostname}%23atmo_mod&lxm=${method}`;
}

// The retired RPC is only a selector for existing OAuth sessions, never a request.
export function reportPermissions(settings: Settings = env) {
	const current = destination(settings);
	const origins = (settings.REPORT_PREVIOUS_ORIGINS ?? '').split(',');
	const selectors = new Set<string>();
	for (const origin of origins) {
		const rpc = reportRpc(origin?.trim());
		if (rpc) selectors.add(rpc);
	}
	const scope = current && current !== 'invalid' ? [current.scope] : [];
	const replay = new Set(scope);
	for (const entry of (settings.REPORT_PREVIOUS_GROUPS ?? '').split(',')) {
		const did = entry.trim();
		if (isDid(did)) replay.add(directIntakeScope(did));
	}
	return {
		scope,
		replayGrantedScopes: [...replay],
		replayGrantedRpc: [...selectors]
	};
}

/** Only an entirely unconfigured installation uses the local inbox. */
export function destination(settings: Settings = env) {
	const { REPORT_ORIGIN: origin, REPORT_GROUP: group, REPORT_HANDLE: recipient } = settings;
	if (origin) return 'invalid';
	if (!group && !recipient) return null;
	if (!isDid(group) || !recipient?.startsWith('@') || !isHandle(recipient.slice(1)))
		return 'invalid';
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
