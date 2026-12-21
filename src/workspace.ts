import { limits } from "./limits";

// Queries behind the workspace tools in src/index.ts. Callers have already checked that the
// calling agent's user owns the workspace. Each object-count cap is enforced by the INSERT itself
// (INSERT ... SELECT ... WHERE count < cap), so parallel calls cannot both pass it.

export type Access = "read" | "write" | "none";
export type Created = "created" | "exists" | "cap";

const changed = (result: D1Result) => result.meta.changes > 0;

async function exists(db: D1Database, sql: string, ...values: unknown[]) {
  return (await db.prepare(sql).bind(...values).first()) !== null;
}

/** Everything an owner needs to manage the workspace: members, agents, projects and channels with their access. */
export async function describeWorkspace(db: D1Database, workspaceId: string) {
  const [workspace, members, agents, projects, channels, memberships] = await db.batch([
    db.prepare("SELECT id AS workspaceId, name, created_at AS createdAt FROM workspaces WHERE id = ?"),
    db.prepare(`
      SELECT u.github_login AS githubLogin, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = ? ORDER BY m.created_at, u.github_login
    `),
    db.prepare(`
      SELECT a.id AS agent, u.github_login AS owner, a.revoked_at IS NOT NULL AS revoked, a.can_manage AS manage
      FROM agents a LEFT JOIN users u ON u.id = a.owner_user_id WHERE a.workspace_id = ? ORDER BY a.id
    `),
    db.prepare("SELECT id FROM projects WHERE workspace_id = ? ORDER BY id"),
    db.prepare(`
      SELECT project_id AS project, channel_key AS channel, retention_days AS retentionDays
      FROM channels WHERE workspace_id = ? ORDER BY project_id, channel_key
    `),
    db.prepare(`
      SELECT project_id AS project, channel_key AS channel, agent_id AS agent, can_write AS canWrite
      FROM channel_memberships WHERE workspace_id = ? ORDER BY agent_id
    `),
  ].map((statement) => statement.bind(workspaceId)));
  type Membership = { project: string; channel: string; agent: string; canWrite: number };
  const access = memberships.results as Membership[];
  return {
    ...(workspace.results[0] as { workspaceId: string; name: string; createdAt: number }),
    role: "owner",
    members: members.results,
    agents: (agents.results as { agent: string; owner: string | null; revoked: number; manage: number }[])
      .map(({ revoked, manage, ...agent }) => ({ ...agent, revoked: revoked === 1, manage: manage === 1 })),
    projects: (projects.results as { id: string }[]).map(({ id }) => id),
    channels: (channels.results as { project: string; channel: string; retentionDays: number | null }[])
      .map((channel) => ({
        ...channel,
        access: access.filter((m) => m.project === channel.project && m.channel === channel.channel)
          .map(({ agent, canWrite }) => ({ agent, access: canWrite ? "write" : "read" })),
      })),
  };
}

export async function createProject(db: D1Database, workspaceId: string, project: string): Promise<Created> {
  const result = await db.prepare(`
    INSERT OR IGNORE INTO projects (workspace_id, id)
    SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM projects WHERE workspace_id = ?1) < ?3
  `).bind(workspaceId, project, limits.projectsPerWorkspace).run();
  if (changed(result)) return "created";
  return await exists(db, "SELECT 1 FROM projects WHERE workspace_id = ? AND id = ?", workspaceId, project)
    ? "exists" : "cap";
}

/** Creates a channel owned by the calling agent, which becomes its first member, with write access. */
export async function createChannel(
  db: D1Database, workspaceId: string, owner: string, project: string, channel: string, retentionDays: number | null,
): Promise<Created | "no_project"> {
  const [inserted] = await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO channels (workspace_id, project_id, channel_key, owner_id, retention_days)
      SELECT ?1, ?2, ?3, ?4, ?5
      WHERE EXISTS (SELECT 1 FROM projects WHERE workspace_id = ?1 AND id = ?2)
        AND (SELECT COUNT(*) FROM channels WHERE workspace_id = ?1) < ?6
    `).bind(workspaceId, project, channel, owner, retentionDays, limits.channelsPerWorkspace),
    // Only for a channel this call just made: it is owned by the caller and has no members yet.
    db.prepare(`
      INSERT OR IGNORE INTO channel_memberships (workspace_id, project_id, channel_key, agent_id, can_write)
      SELECT ?1, ?2, ?3, ?4, 1
      WHERE EXISTS (
        SELECT 1 FROM channels WHERE workspace_id = ?1 AND project_id = ?2 AND channel_key = ?3 AND owner_id = ?4
      ) AND NOT EXISTS (
        SELECT 1 FROM channel_memberships WHERE workspace_id = ?1 AND project_id = ?2 AND channel_key = ?3
      )
    `).bind(workspaceId, project, channel, owner),
  ]);
  if (changed(inserted)) return "created";
  if (await exists(db, "SELECT 1 FROM channels WHERE workspace_id = ? AND project_id = ? AND channel_key = ?",
    workspaceId, project, channel)) return "exists";
  return await exists(db, "SELECT 1 FROM projects WHERE workspace_id = ? AND id = ?", workspaceId, project)
    ? "cap" : "no_project";
}

/** Sets a channel's retention override. False when there is no such channel. */
export async function setChannelRetention(
  db: D1Database, workspaceId: string, project: string, channel: string, retentionDays: number | null,
): Promise<boolean> {
  return changed(await db.prepare(`
    UPDATE channels SET retention_days = ? WHERE workspace_id = ? AND project_id = ? AND channel_key = ?
  `).bind(retentionDays, workspaceId, project, channel).run());
}

/**
 * Grants an active agent of the same workspace read or write access, or removes it with none.
 * False when the channel or the active agent does not exist. Removing access also stops the
 * agent's webhooks on that channel at their next delivery.
 */
export async function setChannelAccess(
  db: D1Database, workspaceId: string, project: string, channel: string, agent: string, access: Access,
): Promise<boolean> {
  if (access === "none") {
    await db.prepare(`
      DELETE FROM channel_memberships WHERE workspace_id = ? AND project_id = ? AND channel_key = ? AND agent_id = ?
    `).bind(workspaceId, project, channel, agent).run();
    return exists(db, "SELECT 1 FROM channels WHERE workspace_id = ? AND project_id = ? AND channel_key = ?",
      workspaceId, project, channel);
  }
  return changed(await db.prepare(`
    INSERT INTO channel_memberships (workspace_id, project_id, channel_key, agent_id, can_write)
    SELECT ?1, ?2, ?3, ?4, ?5
    WHERE EXISTS (SELECT 1 FROM channels WHERE workspace_id = ?1 AND project_id = ?2 AND channel_key = ?3)
      AND EXISTS (SELECT 1 FROM agents WHERE workspace_id = ?1 AND id = ?4 AND revoked_at IS NULL)
    ON CONFLICT (workspace_id, project_id, channel_key, agent_id) DO UPDATE SET can_write = excluded.can_write
  `).bind(workspaceId, project, channel, agent, Number(access === "write")).run());
}

/**
 * Creates an agent owned by the user. Revoked agents keep their id and their row for good, so they
 * do not count toward the active cap, but too many revoked in the last day block new agents
 * ("churn"): otherwise a create-and-revoke loop could grow D1 without bound.
 */
export async function createAgent(
  db: D1Database, workspaceId: string, userId: string, agent: string, now = Date.now(),
): Promise<Created | "churn"> {
  const result = await db.prepare(`
    INSERT OR IGNORE INTO agents (workspace_id, id, owner_user_id)
    SELECT ?1, ?2, ?3
    WHERE (SELECT COUNT(*) FROM agents WHERE workspace_id = ?1 AND owner_user_id = ?3 AND revoked_at IS NULL) < ?4
      AND (SELECT COUNT(*) FROM agents WHERE workspace_id = ?1 AND owner_user_id = ?3 AND revoked_at > ?6) < ?5
  `).bind(workspaceId, agent, userId, limits.agentsPerUserPerWorkspace, limits.agentRevocationsPerUserPerDay,
    now - 86_400_000).run();
  if (changed(result)) return "created";
  if (await exists(db, "SELECT 1 FROM agents WHERE workspace_id = ? AND id = ?", workspaceId, agent)) return "exists";
  return await exists(db, `
    SELECT 1 WHERE (SELECT COUNT(*) FROM agents WHERE workspace_id = ? AND owner_user_id = ? AND revoked_at IS NULL) >= ?
  `, workspaceId, userId, limits.agentsPerUserPerWorkspace) ? "cap" : "churn";
}

/**
 * Revokes an agent and its tokens in one batch. Its MCP sessions, tokens and webhooks stop at
 * their next check. An owner's last active agent, and their last agent that may manage the
 * workspace, are kept, so nobody locks themselves out.
 */
export async function revokeAgent(
  db: D1Database, workspaceId: string, agent: string, now = Date.now(),
): Promise<"revoked" | "missing" | "last_agent" | "last_manager"> {
  const others = (filter: string) => `(
    SELECT COUNT(*) FROM agents o
    WHERE o.workspace_id = ?1 AND o.owner_user_id = agents.owner_user_id AND o.revoked_at IS NULL${filter}
  ) > 1`;
  const [revoked] = await db.batch([
    db.prepare(`
      UPDATE agents SET revoked_at = ?3
      WHERE workspace_id = ?1 AND id = ?2 AND revoked_at IS NULL AND (owner_user_id IS NULL OR (
        ${others("")} AND (can_manage = 0 OR ${others(" AND o.can_manage = 1")})
      ))
    `).bind(workspaceId, agent, now),
    db.prepare(`
      UPDATE agent_tokens SET revoked_at = ?3
      WHERE workspace_id = ?1 AND agent_id = ?2 AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM agents WHERE workspace_id = ?1 AND id = ?2 AND revoked_at IS NOT NULL)
    `).bind(workspaceId, agent, now),
  ]);
  if (changed(revoked)) return "revoked";
  const kept = await db.prepare("SELECT can_manage FROM agents WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL")
    .bind(workspaceId, agent).first<{ can_manage: number }>();
  if (!kept) return "missing";
  const active = await db.prepare(`
    SELECT COUNT(*) AS n FROM agents o JOIN agents a ON a.workspace_id = o.workspace_id AND a.owner_user_id = o.owner_user_id
    WHERE a.workspace_id = ? AND a.id = ? AND o.revoked_at IS NULL
  `).bind(workspaceId, agent).first<number>("n");
  return active !== null && active > 1 && kept.can_manage === 1 ? "last_manager" : "last_agent";
}

/**
 * Lets an active agent of the given user run the workspace tools, or stops it. An agent cannot
 * take this from itself, so the caller always keeps a way back in.
 */
export async function setAgentManage(
  db: D1Database, workspaceId: string, userId: string, caller: string, agent: string, manage: boolean,
): Promise<"ok" | "self" | "missing"> {
  if (agent === caller && !manage) return "self";
  // SQLite counts a matched row as changed even when the value stays the same.
  return changed(await db.prepare(`
    UPDATE agents SET can_manage = ?4 WHERE workspace_id = ?1 AND id = ?2 AND owner_user_id = ?3 AND revoked_at IS NULL
  `).bind(workspaceId, agent, userId, Number(manage)).run()) ? "ok" : "missing";
}
