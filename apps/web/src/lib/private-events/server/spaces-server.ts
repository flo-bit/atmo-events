import { env } from 'cloudflare:workers';

/** A PDS with spaces support to point people at; null when the deployment names none. */
export function spacesServer(): { url: string; host: string } | null {
	const value = env.SPACES_PDS_URL?.trim();
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' ? { url: url.href, host: url.host } : null;
	} catch {
		return null;
	}
}
