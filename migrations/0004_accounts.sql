-- People, as opposed to agents. A user is a GitHub account; an agent is a bus identity in one
-- workspace, owned by one user. Sign-in reads agents.owner_user_id; agents.github_user_id is no
-- longer read or written (SQLite cannot drop a UNIQUE column), and new agents leave it NULL.
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,            -- GitHub numeric user id, which never changes
  github_login TEXT NOT NULL DEFAULT '',   -- refreshed at each sign-in; '' for backfilled rows
  created_at INTEGER NOT NULL,
  suspended_at INTEGER                     -- blocks sign-in and sign-up; the workspace is untouched
);

-- Only 'owner' rows are written for now. The other roles are allowed by the CHECK so adding them
-- later does not need a table rebuild.
CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_by_user ON workspace_members (user_id);

-- The waitlist, and the operator's approvals. user_id is the GitHub numeric id. It has no foreign
-- key, so the operator can approve an account before it first signs in.
CREATE TABLE signup_requests (
  user_id TEXT PRIMARY KEY NOT NULL,
  github_login TEXT NOT NULL DEFAULT '',
  requested_at INTEGER NOT NULL,
  approved_at INTEGER
);

ALTER TABLE workspaces ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE workspaces ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
-- The operator's lever: a suspended workspace keeps its data but every access check refuses it.
ALTER TABLE workspaces ADD COLUMN suspended_at INTEGER;
ALTER TABLE workspaces ADD COLUMN suspended_reason TEXT;
ALTER TABLE workspaces ADD COLUMN deleted_at INTEGER;

ALTER TABLE agents ADD COLUMN owner_user_id TEXT REFERENCES users(id);
CREATE INDEX agents_by_owner ON agents (owner_user_id, workspace_id);

-- Backfill: every active hand-linked GitHub account becomes a user that owns its agent and its
-- workspace. project_grants is kept for now and dropped by a later migration; nothing reads it.
UPDATE workspaces SET name = id WHERE name = '';
INSERT OR IGNORE INTO users (id, github_login, created_at)
  SELECT DISTINCT github_user_id, '', 0 FROM agents WHERE github_user_id IS NOT NULL AND revoked_at IS NULL;
UPDATE agents SET owner_user_id = github_user_id
  WHERE github_user_id IS NOT NULL AND revoked_at IS NULL AND owner_user_id IS NULL;
INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at)
  SELECT workspace_id, github_user_id, 'owner', 0 FROM agents WHERE github_user_id IS NOT NULL AND revoked_at IS NULL;
