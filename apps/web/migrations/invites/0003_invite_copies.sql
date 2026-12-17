CREATE TABLE IF NOT EXISTS invite_copies (
	link_id TEXT PRIMARY KEY REFERENCES invite_links(id) ON DELETE CASCADE,
	key_version TEXT NOT NULL,
	iv TEXT NOT NULL,
	ciphertext TEXT NOT NULL
) WITHOUT ROWID;

-- Also covers revocation by a rolled-back Worker that knows only invite_links.
CREATE TRIGGER IF NOT EXISTS forget_invite_copy
AFTER UPDATE OF revoked_at ON invite_links WHEN NEW.revoked_at IS NOT NULL
BEGIN
	DELETE FROM invite_copies WHERE link_id = NEW.id;
END;
