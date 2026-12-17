CREATE TABLE IF NOT EXISTS guest_settings (
	host_did TEXT NOT NULL,
	event_key TEXT NOT NULL,
	event_cid TEXT NOT NULL,
	PRIMARY KEY (host_did, event_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS guest_slots (
	host_did TEXT NOT NULL,
	event_key TEXT NOT NULL,
	receipt_hash TEXT NOT NULL,
	rkey TEXT NOT NULL UNIQUE,
	lease_until INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (host_did, event_key, receipt_hash)
) WITHOUT ROWID;
