import { env } from 'cloudflare:workers';
import { isDid, isHandle } from '@atcute/lexicons/syntax';

export const method = 'tools.atmo.moderation.createReport';

type Settings = Pick<
	Cloudflare.Env,
	'REPORT_ORIGIN' | 'REPORT_GROUP' | 'REPORT_HANDLE' | 'REPORT_PREVIOUS_ORIGINS'
>;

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

/** Former hosts select only this method for grant conservation, never a request or destination. */
export function reportPermissions(settings: Settings = env) {
	const current = destination(settings);
	const origins = [settings.REPORT_ORIGIN, ...(settings.REPORT_PREVIOUS_ORIGINS ?? '').split(',')];
	const selectors = new Set<string>();
	for (const origin of origins) {
		const rpc = reportRpc(origin?.trim());
		if (rpc) selectors.add(rpc.scope);
	}
	return {
		scope: current && current !== 'invalid' ? [current.scope] : [],
		replayGrantedRpc: [...selectors]
	};
}

/** Only an entirely unconfigured installation uses the local inbox. */
export function destination(settings: Settings = env) {
	const { REPORT_ORIGIN: origin, REPORT_GROUP: group, REPORT_HANDLE: recipient } = settings;
	if (!origin && !group && !recipient) return null;
	const rpc = reportRpc(origin);
	if (
		!origin ||
		!rpc ||
		!isDid(group) ||
		!recipient?.startsWith('@') ||
		!isHandle(recipient.slice(1))
	)
		return 'invalid';
	return {
		origin,
		group,
		recipient,
		...rpc,
		// An equality guard for a stale page, never used to select a destination.
		version: JSON.stringify([origin, group, recipient])
	};
}
