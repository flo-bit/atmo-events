import { env } from 'cloudflare:workers';
import { isDid, isHandle } from '@atcute/lexicons/syntax';

export const method = 'tools.atmo.moderation.createReport';

/** Only an entirely unconfigured installation uses the local inbox. */
export function destination(
	settings: Pick<Cloudflare.Env, 'REPORT_ORIGIN' | 'REPORT_GROUP' | 'REPORT_HANDLE'> = env
) {
	const { REPORT_ORIGIN: origin, REPORT_GROUP: group, REPORT_HANDLE: recipient } = settings;
	if (!origin && !group && !recipient) return null;
	if (
		!origin ||
		!URL.canParse(origin) ||
		!isDid(group) ||
		!recipient?.startsWith('@') ||
		!isHandle(recipient.slice(1))
	)
		return 'invalid';
	const url = new URL(origin);
	if (origin !== url.origin || url.protocol !== 'https:' || url.port || !isHandle(url.hostname))
		return 'invalid';
	const aud = `did:web:${url.hostname}#atmo_mod` as const;
	const scope = `rpc?aud=did:web:${url.hostname}%23atmo_mod&lxm=${method}`;
	return {
		origin,
		group,
		recipient,
		scope,
		capability: { type: 'rpc', aud, lxm: method } as const,
		// An equality guard for a stale page, never used to select a destination.
		version: JSON.stringify([origin, group, recipient])
	};
}
