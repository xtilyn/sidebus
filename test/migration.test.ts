import { applyD1Migrations } from "cloudflare:test";
import { expect, test } from "vitest";
import { bindings } from "./helpers";

// Storage is shared by the tests in a file, so this file holds only this test: it needs a
// database that has seen 0001-0003 and nothing else.

test("0004_accounts turns hand-linked agents into users that own their workspaces", async () => {
  const db = bindings.CONTROL;
  const migrations = bindings.TEST_MIGRATIONS;
  const accounts = migrations.findIndex(({ name }) => name.startsWith("0004_"));
  expect(accounts).toBe(3);
  await applyD1Migrations(db, migrations.slice(0, accounts));

  await db.batch([
    "INSERT INTO workspaces (id) VALUES ('personal'), ('team')",
    "INSERT INTO projects (workspace_id, id) VALUES ('personal', 'demo'), ('team', 'demo')",
    `INSERT INTO agents (workspace_id, id, github_user_id, revoked_at) VALUES
       ('personal', 'listener', '1', NULL), ('personal', 'poster', NULL, NULL),
       ('team', 'lead', '2', NULL), ('team', 'gone', '3', 5)`,
    "INSERT INTO project_grants VALUES ('personal', 'demo', 'listener')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('personal', 'demo', 'first-exchange', 'listener')",
    "INSERT INTO channel_memberships VALUES ('personal', 'demo', 'first-exchange', 'listener', 1)",
  ].map((sql) => db.prepare(sql)));

  await applyD1Migrations(db, migrations);

  const rows = async (sql: string) => (await db.prepare(sql).all()).results;
  expect(await rows("SELECT id, github_login AS login, suspended_at AS suspended FROM users ORDER BY id")).toEqual([
    { id: "1", login: "", suspended: null }, { id: "2", login: "", suspended: null },
  ]);
  expect(await rows("SELECT workspace_id AS ws, user_id AS user, role FROM workspace_members ORDER BY user_id")).toEqual([
    { ws: "personal", user: "1", role: "owner" }, { ws: "team", user: "2", role: "owner" },
  ]);
  expect(await rows("SELECT workspace_id AS ws, id, owner_user_id AS owner FROM agents ORDER BY workspace_id, id")).toEqual([
    { ws: "personal", id: "listener", owner: "1" }, { ws: "personal", id: "poster", owner: null },
    { ws: "team", id: "gone", owner: null }, { ws: "team", id: "lead", owner: "2" },
  ]);
  expect(await rows("SELECT id, name, suspended_at AS suspended, deleted_at AS deleted FROM workspaces ORDER BY id")).toEqual([
    { id: "personal", name: "personal", suspended: null, deleted: null },
    { id: "team", name: "team", suspended: null, deleted: null },
  ]);
  // project_grants is kept until a later migration, and channel data is untouched.
  expect(await rows("SELECT agent_id AS agent FROM project_grants")).toEqual([{ agent: "listener" }]);
  expect(await rows("SELECT agent_id AS agent, can_write AS write FROM channel_memberships"))
    .toEqual([{ agent: "listener", write: 1 }]);
  expect(await rows("SELECT * FROM signup_requests")).toEqual([]);
});
