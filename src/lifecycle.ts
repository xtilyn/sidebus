import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { type ChannelDO, channelStub } from "./channel";
import { recordError, type TelemetryEnv } from "./telemetry";

// Channel, workspace and account deletion. A single channel is erased on the spot (deleteChannel).
// Deleting a workspace or an account is two-phase: a request sets workspaces.deleted_at,
// which every access check already joins on, so access stops at once. The hourly cron then
// erases the data in bounded, idempotent steps (runPendingDeletions), so a crash or a subrequest
// limit part-way through just resumes on the next run.

export type GrantApi = Pick<OAuthHelpers, "listUserGrants" | "revokeGrant">;
export type LifecycleEnv = TelemetryEnv & { CONTROL: D1Database; CHANNEL: DurableObjectNamespace<ChannelDO> };

// Channel Durable Objects purged per cron run, across all workspaces. Each purge is one
// subrequest; this stays well under the Free plan's 50 with room for D1 and KV calls.
export const channelsPerRun = 20;

/**
 * Deletes one channel now, with its messages and webhooks. False when there is no such channel.
 * Access goes first, so it stops at once; then the storage; then the row. If the purge fails, the
 * row stays with no members, and deleting the channel again finishes the job.
 */
export async function deleteChannel(
  env: Pick<LifecycleEnv, "CONTROL" | "CHANNEL">, workspaceId: string, project: string, channel: string,
): Promise<boolean> {
  const db = env.CONTROL;
  const forChannel = (sql: string) =>
    db.prepare(`${sql} WHERE workspace_id = ? AND project_id = ? AND channel_key = ?`).bind(workspaceId, project, channel);
  if (!await forChannel("SELECT 1 FROM channels").first()) return false;
  await forChannel("DELETE FROM channel_memberships").run();
  await channelStub(env.CHANNEL, workspaceId, project, channel).purge({ reusable: true });
  // Members again: someone may have been given access during the purge.
  await db.batch([forChannel("DELETE FROM channel_memberships"), forChannel("DELETE FROM channels")]);
  return true;
}

/** Marks a workspace deleted. False when it does not exist or was already deleted. */
export async function requestWorkspaceDeletion(db: D1Database, workspaceId: string, now = Date.now()): Promise<boolean> {
  const { meta } = await db.prepare("UPDATE workspaces SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL")
    .bind(now, workspaceId).run();
  return meta.changes > 0;
}

/**
 * Revokes a user's OAuth grants, with their access and refresh tokens. With a workspace, only
 * grants for that workspace (and older grants that do not record one) are revoked, so the
 * user's sign-ins elsewhere keep working. grant userId is the GitHub id (see identity.ts).
 */
export async function revokeGrants(api: GrantApi, userId: string, workspaceId?: string): Promise<number> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listUserGrants(userId, { cursor });
    for (const grant of page.items) {
      const granted = (grant.metadata as { workspaceId?: unknown } | undefined)?.workspaceId;
      if (workspaceId === undefined || granted === undefined || granted === workspaceId) ids.push(grant.id);
    }
    cursor = page.cursor;
  } while (cursor);
  // Listed first, then revoked, so deleting keys does not disturb the listing.
  for (const id of ids) await api.revokeGrant(id, userId);
  return ids.length;
}

/**
 * Deletes the users row once nothing refers to it: no membership and no agent it owns. A
 * suspended user's row (id, login, suspension) is kept as a tombstone, because signIn checks
 * suspended_at on it; erasing it would let the same GitHub account sign up again.
 */
function deleteOrphanUsers(db: D1Database, userIds: string[]) {
  return db.prepare(`
    DELETE FROM users WHERE id IN (SELECT value FROM json_each(?1)) AND suspended_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.user_id = users.id)
      AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.owner_user_id = users.id)
  `).bind(JSON.stringify(userIds));
}

/**
 * Deletes a user's account: every workspace they own is marked deleted (the cron erases it and
 * then the users row), their agents and memberships elsewhere are removed, their waitlist or
 * approval record is deleted, and every OAuth grant is revoked now. Messages they posted in
 * workspaces they do not own stay there until retention or that workspace's deletion.
 */
export async function deleteAccount(db: D1Database, api: GrantApi, userId: string, now = Date.now()) {
  const owned = "SELECT workspace_id FROM workspace_members WHERE user_id = ?1 AND role = 'owner'";
  const [workspaces] = await db.batch([
    db.prepare(`UPDATE workspaces SET deleted_at = ?2 WHERE deleted_at IS NULL AND id IN (${owned})`).bind(userId, now),
    // In workspaces someone else owns: revoke the user's agents with their tokens, and drop the
    // link to the user. Tokens first, while the agents still name their owner.
    db.prepare(`
      UPDATE agent_tokens SET revoked_at = ?2
      WHERE revoked_at IS NULL AND (workspace_id, agent_id) IN (
        SELECT workspace_id, id FROM agents WHERE owner_user_id = ?1 AND workspace_id NOT IN (${owned})
      )
    `).bind(userId, now),
    db.prepare(`
      DELETE FROM agent_sessions WHERE (workspace_id, agent_id) IN (
        SELECT workspace_id, id FROM agents WHERE owner_user_id = ?1 AND workspace_id NOT IN (${owned})
      )
    `).bind(userId),
    db.prepare(`
      UPDATE agents SET revoked_at = COALESCE(revoked_at, ?2), owner_user_id = NULL
      WHERE owner_user_id = ?1 AND workspace_id NOT IN (${owned})
    `).bind(userId, now),
    db.prepare(`DELETE FROM workspace_members WHERE user_id = ?1 AND role != 'owner'`).bind(userId),
    db.prepare("DELETE FROM signup_requests WHERE user_id = ?").bind(userId),
    deleteOrphanUsers(db, [userId]),
  ]);
  const grants = await revokeGrants(api, userId);
  return { workspaces: workspaces.meta.changes, grants };
}

/**
 * Erases deleted workspaces, oldest first: each channel's Durable Object is purged and its D1
 * rows deleted, up to channelsPerRun per run. A workspace with no channels left has its grants
 * revoked and its remaining D1 rows deleted in one batch, children first for the foreign keys,
 * and then the users row of any member nothing else refers to.
 */
export async function runPendingDeletions(env: LifecycleEnv, api: GrantApi) {
  const db = env.CONTROL;
  let budget = channelsPerRun;
  let channels = 0;
  let workspaces = 0;
  let failed = 0;
  const { results: pending } = await db.prepare(
    "SELECT id FROM workspaces WHERE deleted_at IS NOT NULL ORDER BY deleted_at LIMIT 10",
  ).all<{ id: string }>();
  for (const { id: workspaceId } of pending) {
    if (budget === 0) break;
    // One failing workspace must not block the ones queued behind it: log it and move on, and
    // the next run retries it.
    try {
      const { results: batch } = await db.prepare(`
        SELECT project_id AS project, channel_key AS channel FROM channels WHERE workspace_id = ? LIMIT ?
      `).bind(workspaceId, budget).all<{ project: string; channel: string }>();
      // Counted before the purges, so a workspace that fails still spends its subrequests.
      budget -= batch.length;
      // Storage first, then the rows: if a purge fails, the row stays and the next run retries it.
      await Promise.all(batch.map(({ project, channel }) =>
        channelStub(env.CHANNEL, workspaceId, project, channel).purge()));
      if (batch.length) {
        await db.batch(batch.flatMap(({ project, channel }) => [
          db.prepare("DELETE FROM channel_memberships WHERE workspace_id = ? AND project_id = ? AND channel_key = ?"),
          db.prepare("DELETE FROM channels WHERE workspace_id = ? AND project_id = ? AND channel_key = ?"),
        ].map((statement) => statement.bind(workspaceId, project, channel))));
      }
      channels += batch.length;
      if (budget === 0) break; // There may be more channels; the next run continues.

      const { results: users } = await db.prepare(`
        SELECT user_id AS id FROM workspace_members WHERE workspace_id = ?1
        UNION SELECT owner_user_id FROM agents WHERE workspace_id = ?1 AND owner_user_id IS NOT NULL
      `).bind(workspaceId).all<{ id: string }>();
      for (const { id } of users) await revokeGrants(api, id, workspaceId);
      await db.batch([
        ...[
          "DELETE FROM agent_sessions WHERE workspace_id = ?",
          "DELETE FROM agent_tokens WHERE workspace_id = ?",
          "DELETE FROM project_grants WHERE workspace_id = ?",
          "DELETE FROM channel_memberships WHERE workspace_id = ?",
          "DELETE FROM agents WHERE workspace_id = ?",
          "DELETE FROM projects WHERE workspace_id = ?",
          "DELETE FROM workspace_members WHERE workspace_id = ?",
          "DELETE FROM workspaces WHERE id = ?",
        ].map((sql) => db.prepare(sql).bind(workspaceId)),
        deleteOrphanUsers(db, users.map(({ id }) => id)),
      ]);
      workspaces += 1;
    } catch (error) {
      failed += 1;
      recordError(env, { event: "maintenance", surface: "cron", reason: "workspace_purge", workspaceId }, error);
    }
  }
  return { channels, workspaces, failed };
}
