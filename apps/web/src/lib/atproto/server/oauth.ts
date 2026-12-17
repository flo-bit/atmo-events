import { env } from 'cloudflare:workers';
import { dev } from '$app/env';
import { PUBLIC_SIGNUP_PDS_URL } from '$app/env/public';
import { createAtprotoAuth, type AtprotoAuth } from '@svelte-atproto/oauth/server';
import { cloudflareD1Sessions, cloudflareKV } from '@svelte-atproto/oauth/server/stores/cloudflare';
import { ALLOW_SIGNUP, DEV_PORT, LOGOUT_PATH, REDIRECT_PATH, scopes, signUpPDS } from '../settings';
import { oauthNetwork } from '../../spaces/server/other-servers';
import { oauthOrigin } from './origin';
import { declaredHostScopes, LEGACY_BETA_SCOPE } from '../../private-events/scopes';
import { publishScopes } from '../../event-pages/page';
import { pagesEnabled } from '../../event-pages/creators';
import { GROUP_PERSON_SCOPES } from '../../groups/scopes';
import { groupsEnabled } from '../../groups/server/enabled';
import { reportPermissions } from '../../moderation/destination.server';
import { groupLinkClient } from '../../groups/server/link-client';

let auth: AtprotoAuth | undefined;

/** Construct lazily: Worker bindings are unavailable during prerender/build. */
export function getAuth(): AtprotoAuth {
	if (auth) return auth;
	const reports = reportPermissions();
	const hostScopes = declaredHostScopes();
	return (auth = createAtprotoAuth({
		origin: oauthOrigin(env.OAUTH_PUBLIC_URL),
		cookieSecret: env.COOKIE_SECRET,
		clientAssertionKey: env.CLIENT_ASSERTION_KEY,
		replayGrantedRpc: reports.replayGrantedRpc,
		// Never replay a declined reporting permission during another upgrade.
		replayGrantedScopes: reports.replayGrantedScopes,
		// The beta scope is declared only so people who once asked for it can still ask for more.
		scope: [
			...scopes,
			...(pagesEnabled() ? publishScopes : []),
			...reports.scope,
			...hostScopes,
			LEGACY_BETA_SCOPE,
			// Groups' (acting in one), declared while groups are on and requested when someone sets out to.
			// Private events' guest scope, which groups also ask for, once.
			...(groupsEnabled() ? GROUP_PERSON_SCOPES.filter((scope) => !hostScopes.includes(scope)) : [])
		],
		signupPDS: ALLOW_SIGNUP
			? (PUBLIC_SIGNUP_PDS_URL ?? signUpPDS[dev ? 'development' : 'production'])
			: undefined,
		redirectPath: REDIRECT_PATH,
		logoutPath: LOGOUT_PATH,
		devPort: DEV_PORT,
		// Every request the library makes has a time limit, and none that posts follows a
		// redirect: the servers it talks to are ones other people chose.
		network: oauthNetwork(),
		// Sessions live in a D1 database of their own, with the lock that guards token refresh
		// across Workers; no requestLock of ours. By name, so `vite dev` creates the table in the
		// local database on first use. Deployed, the table comes from migrations/oauth, and a
		// missing binding or table fails every sign-in rather than falling back to memory.
		// Everything that needs a session goes through this library: api.restoreSession(did) for
		// an account other than the one making the request.
		sessions: cloudflareD1Sessions('OAUTH_DB'),
		// Signing in as a group, while groups are on: a second client with its own client_id. Its
		// sessions are kept in the same table, each under the person who approved it, and no cookie
		// restores one.
		delegated: groupLinkClient(),
		// Callback state stays in KV: a stale read fails one sign-in and cannot damage a grant.
		// A missing local binding falls back to memory.
		states: () => (env.OAUTH_STATES ? cloudflareKV(env.OAUTH_STATES, { ttl: 600 }) : undefined)
	}));
}
