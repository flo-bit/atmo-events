-- Invite links to private events, for the INVITES_DB database, and nothing else.
-- A link's secret is never stored: only a SHA-256 verifier of it.
-- The same statements as INVITE_SCHEMA in src/lib/private-events/server/invite-store.ts; a test
-- keeps the two the same.
-- Apply before deploying: wrangler d1 migrations apply atmo-events-invites --remote
CREATE TABLE IF NOT EXISTS invite_links (
	id TEXT PRIMARY KEY,
	verifier TEXT NOT NULL,
	host_did TEXT NOT NULL,
	event_key TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	revoked_at INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS invite_links_event ON invite_links (host_did, event_key, revoked_at);
