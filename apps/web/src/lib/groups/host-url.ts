// The groups settings as the Worker and contrail's CLI alike read them. Groups are on when GROUPS
// is `true`, or GROUP_HOST_URL is an http(s) URL: the group host people are pointed at to make a
// group. Pure checks, so the CLI, which runs outside the Worker, can import them.

/** GROUP_HOST_URL: an http(s) URL, or null when blank or anything that is not one. */
export function parseGroupHostUrl(value: string | undefined): URL | null {
	const raw = value?.trim();
	if (!raw) return null;
	try {
		const url = new URL(raw);
		return /^https?:$/.test(url.protocol) ? url : null;
	} catch {
		return null;
	}
}

/** Whether groups are on: GROUPS is `true`, or GROUP_HOST_URL names a group host. Off when neither
 *  is set. */
export function groupsOn(settings: { GROUPS?: string; GROUP_HOST_URL?: string }): boolean {
	return settings.GROUPS === 'true' || parseGroupHostUrl(settings.GROUP_HOST_URL) !== null;
}
