CREATE TABLE workspaces (
  id TEXT PRIMARY KEY NOT NULL
);

CREATE TABLE projects (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE agents (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  id TEXT NOT NULL,
  github_user_id TEXT UNIQUE,
  revoked_at INTEGER,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE project_grants (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, agent_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id)
);

CREATE TABLE channels (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  channel_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, channel_key),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects(workspace_id, id),
  FOREIGN KEY (workspace_id, owner_id) REFERENCES agents(workspace_id, id)
);

CREATE TABLE channel_memberships (
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  channel_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  can_write INTEGER NOT NULL CHECK (can_write IN (0, 1)),
  PRIMARY KEY (workspace_id, project_id, channel_key, agent_id),
  FOREIGN KEY (workspace_id, project_id, channel_key) REFERENCES channels(workspace_id, project_id, channel_key),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id)
);

CREATE TABLE agent_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (workspace_id, agent_id) REFERENCES agents(workspace_id, id)
);
