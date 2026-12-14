import { isDid } from '@atcute/lexicons/syntax';

/** Operator configuration only. Empty means nobody has moderator access. */
export function moderatorDids(value: string | undefined, variable = 'MODERATOR_DIDS'): string[] {
	const dids = [...new Set((value ?? '').split(/[\s,]+/).filter(Boolean))];
	if (dids.some((did) => !isDid(did) || !/^did:(plc|web):/.test(did))) {
		throw new TypeError(`${variable} must contain comma-separated did:plc or did:web identifiers`);
	}
	return dids;
}

/** Public action authors, not dashboard access. Keep the report recipient independent. */
export function moderationConfig(settings: {
	MODERATOR_DIDS?: string;
	MODERATION_SOURCE_DIDS?: string;
}) {
	const personal = moderatorDids(settings.MODERATOR_DIDS);
	const sources = moderatorDids(settings.MODERATION_SOURCE_DIDS, 'MODERATION_SOURCE_DIDS');
	return { moderators: [...new Set([...personal, ...sources])], reports: false as const };
}
