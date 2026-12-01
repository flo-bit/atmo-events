// Addresses in a space, as the permissioned data proposal writes them since the November 24 alpha:
// `at:space/{authority}/{type}/{key}`. A PDS on that alpha refuses the earlier
// `at://{authority}/space/…` form as an invalid space-ref. Values only, so pages can import them.

export function spaceUri(authority: string, type: string, key: string): string {
	return `at:space/${authority}/${type}/${key}`;
}

/** A space record's URI, in the form `getRecord` returns. */
export function spaceRecordUri(
	space: string,
	repo: string,
	collection: string,
	rkey: string
): string {
	return `${space}/${repo}/${collection}/${rkey}`;
}

/** The authority and key of a space URI; null for anything else. */
export function parseSpaceUri(
	uri: string
): { authority: string; type: string; key: string } | null {
	const match = /^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
	return match ? { authority: match[1], type: match[2], key: match[3] } : null;
}
