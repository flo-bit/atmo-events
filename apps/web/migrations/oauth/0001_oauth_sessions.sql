-- OAuth sessions (refresh tokens and DPoP keys) for the OAUTH_DB database, and nothing else.
-- The output of d1SessionSchema() from @svelte-atproto/oauth; a test keeps the two the same.
-- Apply before deploying: wrangler d1 migrations apply atmo-events-oauth --remote
CREATE TABLE IF NOT EXISTS oauth_sessions (
	did TEXT PRIMARY KEY,
	session_json TEXT,
	lease_id TEXT,
	lease_expires_at INTEGER,
	committed_leases TEXT NOT NULL DEFAULT '[]',
	issued_at INTEGER,
	refreshed_at INTEGER,
	access_token_expires_at INTEGER,
	confidential INTEGER,
	issuer TEXT,
	written_at INTEGER
) WITHOUT ROWID;
