import { env } from 'cloudflare:workers';

/** Where group code keeps its notes and short-lived caches (a join asked for, a link dropped for a
 *  role, which groups a host holds), each under a `group:` prefix and with a time to live. Nothing
 *  here is a record of its own: the group host and each person's server hold those. It is the
 *  namespace the sign-in library keeps callback state in, so groups need no binding of their own. */
export const groupsKV = (): KVNamespace => env.OAUTH_STATES;

/** The rest of each key under `prefix`, every page. */
export async function listKeys(kv: KVNamespace, prefix: string): Promise<string[]> {
	const names: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await kv.list({ prefix, cursor });
		for (const { name } of page.keys) names.push(name.slice(prefix.length));
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);
	return names;
}
