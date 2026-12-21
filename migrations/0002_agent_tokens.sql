-- agent_tokens.id holds the SHA-256 hex digest of the bearer token; the token itself is never stored.
ALTER TABLE agent_tokens ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_tokens ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX agent_tokens_by_agent ON agent_tokens (workspace_id, agent_id);
