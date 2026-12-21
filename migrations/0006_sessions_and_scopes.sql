-- What an agent token may do: 'read' (GET only), 'status' (read, and report sessions) or 'full'.
-- Tokens made before this migration keep full access.
ALTER TABLE agent_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('read', 'status', 'full'));

-- One row per client session that reports its status, for dashboards. Rows are short-lived: the
-- hourly cron purges them (see src/sessions.ts). task is a line the agent wrote about its work.
CREATE TABLE agent_sessions (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('working', 'idle', 'ended')),
  task TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id)
);
CREATE INDEX agent_sessions_by_last_seen ON agent_sessions (last_seen_at);
