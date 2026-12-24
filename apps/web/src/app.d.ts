// See https://svelte.dev/docs/kit/types#app.d.ts
// for information about these interfaces
import type { OAuthSession } from '@atcute/oauth-node-client';
import type { Client } from '@atcute/client';
import type { Did } from '@atcute/lexicons';

declare global {
	namespace App {
		// interface Error {}
		interface Locals {
			session: OAuthSession | null;
			client: Client | null;
			did: Did | null;
		}
		interface PageData {
			atTags?: import('@atmo-dev/kit/at-tags').AtTagMetadata;
			pageTitle?: string;
			eventViewport?: boolean;
			pageDescription?: string;
			ogImage?: string;
			/** The link preview's title, when it is not the page's. */
			ogTitle?: string;
			reportSubject?: import('./lib/moderation/reporting').ReportSubject;
			/** No description, title or image for link previews: the page is not to be shown around. */
			noPreview?: boolean;
		}
		// interface PageState {}
	}
	namespace Cloudflare {
		interface Env {
			/** OAuth sessions and nothing else. Only the OAuth library reads or writes it. */
			OAUTH_DB: D1Database;
			/** Invite links to private events and nothing else; never a link's secret. */
			INVITES_DB: D1Database;
			INVITE_COPY_KEYS?: string;
			OAUTH_STATES: KVNamespace;
			/** The reply bot's own app-password session, under `bot:session:*`. */
			BOT_SESSIONS: KVNamespace;
			CLIENT_ASSERTION_KEY: string;
			COOKIE_SECRET: string;
			OAUTH_PUBLIC_URL: string;
			DB: D1Database;
			/** Stable private report storage; never swap with projection generations. */
			REPORTS_DB: D1Database;
			/** Reject stale service configuration rather than silently switching transport. */
			REPORT_ORIGIN?: string;
			/** Comma-separated former service origins, for OAuth replay policy only. */
			REPORT_PREVIOUS_ORIGINS?: string;
			/** Retired team selectors for OAuth history only, never declared or requested. */
			REPORT_PREVIOUS_GROUPS?: string;
			REPORT_GROUP?: string;
			REPORT_HANDLE?: string;
			/** Additional public action authors. Never grants dashboard access. */
			MODERATION_SOURCE_DIDS?: string;
			/** Personal dashboard access and public action authors. */
			MODERATOR_DIDS?: string;
			ASSETS?: Fetcher;
			OG_IMAGES?: R2Bucket;
			OG_DAILY_GENERATION_LIMIT?: string;
			OG_DAILY_NEW_EVENT_RESERVE?: string;
			OG_CYCLE_GENERATION_LIMIT?: string;
			OG_BILLING_CYCLE_START_DAY?: string;
			CRON_SECRET: string;
			/** A PDS with spaces support, to point people at when theirs can't do private events. */
			SPACES_PDS_URL?: string;
			/** Private events and answers as @atmo-dev/contrail-spaces projects them, and nothing
			 *  else. Never DB, which is public and gets replaced. */
			SPACES_DB?: D1Database;
			/** 32 random bytes, base64 (`wrangler secret put`); encrypts the stored space credentials. */
			SPACES_CREDENTIAL_ENCRYPTION_KEY?: string;
			/** "on": private events are read from SPACES_DB; anything else, live from each PDS. */
			PRIVATE_EVENTS_PROJECTION?: string;
			/** Handle or DID of the reply bot, e.g. `going.atmo.rsvp`. */
			BOT_IDENTIFIER?: string;
			/** App password for the bot account (set via `wrangler secret put`). */
			BOT_APP_PASSWORD?: string;
			/** PDS the bot authenticates against; defaults to bsky.social. */
			BOT_PDS_URL?: string;
			/** Public starter-pack creation is limited per client IP, without a DB table. */
			STARTER_PACK_RATE_LIMITER?: RateLimit;
			/** Uses of one invite link, by its id. */
			INVITE_LINK_RATE_LIMITER?: RateLimit;
			/** Uses of any invite link by one person. */
			INVITE_PERSON_RATE_LIMITER?: RateLimit;
			/** Optional geocoder for event address entry/maps, not location search. */
			GEOCODER_URL?: string;
			/** Geocoder API key (LocationIQ), set via `wrangler secret put`. When
			 *  unset, the drip no-ops (it won't fall back to public Nominatim). */
			GEOCODER_KEY?: string;
			/** Optional User-Agent for geocoder requests. */
			GEOCODER_USER_AGENT?: string;
			/** 'true' turns groups on, at any group host, with no group host preferred. */
			GROUPS?: string;
			GROUP_DIRECTORY?: string;
			/** The group host people are pointed at to make a group; setting it turns groups on too. */
			GROUP_HOST_URL?: string;
			/** A separate private database for the Groups projection. */
			GROUPS_DB?: D1Database;
			/** Group hosts nothing is asked of, as origins split by commas or spaces. */
			GROUP_HOSTS_BLOCKED?: string;
			/** How many servers the groups list names; 50 unset. */
			GROUP_SERVERS_SHOWN?: string;
		}
	}
}
import type {} from '@atcute/atproto';
import type {} from '@atcute/bluesky';

export {};
