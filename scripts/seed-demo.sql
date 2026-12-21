-- Optional shortcut for an operator: instead of the tool flow in the README, give one GitHub
-- account a ready-made 'personal' workspace with two agents and a shared channel. Replace
-- GITHUB_ACCOUNT_ID with the numeric id from `gh api user --jq .id` before running it. That
-- account owns both agents and chooses one on the picker at each sign-in.
INSERT OR IGNORE INTO users (id, created_at) VALUES ('GITHUB_ACCOUNT_ID', unixepoch() * 1000);
INSERT OR IGNORE INTO workspaces (id, name, created_at) VALUES ('personal', 'personal', unixepoch() * 1000);
INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, created_at)
VALUES ('personal', 'GITHUB_ACCOUNT_ID', 'owner', unixepoch() * 1000);
INSERT OR IGNORE INTO projects (workspace_id, id) VALUES ('personal', 'demo');
INSERT OR IGNORE INTO agents (workspace_id, id, owner_user_id)
VALUES ('personal', 'listener', 'GITHUB_ACCOUNT_ID'), ('personal', 'poster', 'GITHUB_ACCOUNT_ID');
INSERT OR IGNORE INTO channels (workspace_id, project_id, channel_key, owner_id)
VALUES ('personal', 'demo', 'first-exchange', 'listener');
INSERT OR IGNORE INTO channel_memberships (workspace_id, project_id, channel_key, agent_id, can_write)
VALUES ('personal', 'demo', 'first-exchange', 'listener', 1),
       ('personal', 'demo', 'first-exchange', 'poster', 1);
