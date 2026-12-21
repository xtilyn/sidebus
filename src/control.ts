import type { ChannelAccess, Identity } from "./api-types";

export type { Identity };

// Every access check joins the workspace, so suspending or deleting it (workspaces.suspended_at or
// deleted_at) cuts off MCP sessions, agent tokens and webhooks on their next call.

export async function activeIdentity(db: D1Database, identity: Identity): Promise<boolean> {
  return (await db.prepare(`
    SELECT 1 FROM agents a
    JOIN workspaces w ON w.id = a.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE a.workspace_id = ? AND a.id = ? AND a.revoked_at IS NULL
  `).bind(identity.workspaceId, identity.agentId).first()) !== null;
}

export async function canAccessChannel(
  db: D1Database, identity: Identity, project: string, channel: string, write: boolean,
): Promise<boolean> {
  return (await db.prepare(`
    SELECT 1
    FROM channel_memberships m
    JOIN agents a ON a.workspace_id = m.workspace_id AND a.id = m.agent_id
    JOIN workspaces w ON w.id = m.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE m.workspace_id = ? AND m.agent_id = ? AND m.project_id = ? AND m.channel_key = ?
      AND a.revoked_at IS NULL AND (? = 0 OR m.can_write = 1)
  `).bind(identity.workspaceId, identity.agentId, project, channel, Number(write)).first()) !== null;
}

/** The channels an agent can use, under the same checks as canAccessChannel. */
export async function listChannels(db: D1Database, identity: Identity): Promise<ChannelAccess[]> {
  const { results } = await db.prepare(`
    SELECT m.project_id AS project, m.channel_key AS channel, m.can_write AS canWrite
    FROM channel_memberships m
    JOIN agents a ON a.workspace_id = m.workspace_id AND a.id = m.agent_id AND a.revoked_at IS NULL
    JOIN workspaces w ON w.id = m.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE m.workspace_id = ? AND m.agent_id = ? ORDER BY m.project_id, m.channel_key
  `).bind(identity.workspaceId, identity.agentId).all<{ project: string; channel: string; canWrite: number }>();
  return results.map(({ project, channel, canWrite }) => ({ project, channel, access: canWrite ? "write" : "read" }));
}

export type WorkspaceState = "active" | "suspended" | "deleted" | "missing";

/** Lets callers tell a suspended workspace, whose data is kept, from an agent that lost access. */
export async function workspaceState(db: D1Database, workspaceId: string): Promise<WorkspaceState> {
  const row = await db.prepare(`
    SELECT suspended_at AS suspendedAt, deleted_at AS deletedAt FROM workspaces WHERE id = ?
  `).bind(workspaceId).first<{ suspendedAt: number | null; deletedAt: number | null }>();
  if (!row) return "missing";
  if (row.deletedAt !== null) return "deleted";
  return row.suspendedAt !== null ? "suspended" : "active";
}

/** The channel's retention override in days: null uses the global default, 0 keeps messages forever. */
export async function channelRetentionDays(
  db: D1Database, workspaceId: string, project: string, channel: string,
): Promise<number | null> {
  const row = await db.prepare(`
    SELECT retention_days AS days FROM channels WHERE workspace_id = ? AND project_id = ? AND channel_key = ?
  `).bind(workspaceId, project, channel).first<{ days: number | null }>();
  return row?.days ?? null;
}
