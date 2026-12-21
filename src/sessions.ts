import type { Identity, SessionInfo, SessionState } from "./api-types";
import { limits } from "./limits";

// Session status for dashboards: which agent sessions exist, whether they are live, and what each
// one says it is doing. A client reports its own state (PUT /v1/sessions/:id) when it changes and
// about once a minute in between, so a session that crashed without saying so stops being live.
// A session's task is text its agent wrote: it is never logged.

export const sessionStates = ["working", "idle", "ended"] as const satisfies readonly SessionState[];

const dayMs = 86_400_000;

// Sessions are visible to every agent of the same user in the workspace, and to nobody else. An
// agent without an owner (a hand-made row) sees only its own.
const visible = `s.workspace_id = ?1 AND s.agent_id IN (
  SELECT a.id FROM agents a WHERE a.workspace_id = ?1 AND (a.id = ?2 OR a.owner_user_id = (
    SELECT owner_user_id FROM agents WHERE workspace_id = ?1 AND id = ?2
  ))
)`;

/** Creates or updates one of the agent's sessions. False when the workspace has no room for another. */
export async function reportSession(
  db: D1Database, { workspaceId, agentId }: Identity, sessionId: string, project: string, state: SessionState,
  now = Date.now(),
): Promise<boolean> {
  const [, saved] = await db.batch([
    // At the cap, a new session takes the place of the one that ended longest ago.
    db.prepare(`
      DELETE FROM agent_sessions WHERE rowid IN (
        SELECT rowid FROM agent_sessions WHERE workspace_id = ?1 AND state = 'ended' ORDER BY last_seen_at LIMIT 1
      ) AND (SELECT COUNT(*) FROM agent_sessions WHERE workspace_id = ?1) >= ?4
        AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE workspace_id = ?1 AND agent_id = ?2 AND id = ?3)
    `).bind(workspaceId, agentId, sessionId, limits.sessionsPerWorkspace),
    db.prepare(`
      INSERT INTO agent_sessions (workspace_id, agent_id, id, project, state, started_at, last_seen_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6
      WHERE (SELECT COUNT(*) FROM agent_sessions WHERE workspace_id = ?1) < ?7
        OR EXISTS (SELECT 1 FROM agent_sessions WHERE workspace_id = ?1 AND agent_id = ?2 AND id = ?3)
      ON CONFLICT (workspace_id, agent_id, id) DO UPDATE SET
        project = excluded.project, state = excluded.state, last_seen_at = excluded.last_seen_at
    `).bind(workspaceId, agentId, sessionId, project, state, now, limits.sessionsPerWorkspace),
  ]);
  return saved.meta.changes > 0;
}

/** Sets what a session says it is doing. False when the user has no such session, or it has ended. */
export async function describeSession(
  db: D1Database, { workspaceId, agentId }: Identity, sessionId: string, task: string, now = Date.now(),
): Promise<boolean> {
  const { meta } = await db.prepare(`
    UPDATE agent_sessions AS s SET task = ?4, last_seen_at = ?5 WHERE ${visible} AND s.id = ?3 AND s.state != 'ended'
  `).bind(workspaceId, agentId, sessionId, task, now).run();
  return meta.changes > 0;
}

export async function listSessions(
  db: D1Database, { workspaceId, agentId }: Identity, now = Date.now(),
): Promise<SessionInfo[]> {
  const { results } = await db.prepare(`
    SELECT s.id AS sessionId, s.agent_id AS agent, s.project, s.state, s.task,
           s.started_at AS startedAt, s.last_seen_at AS lastSeenAt
    FROM agent_sessions s WHERE ${visible} ORDER BY s.last_seen_at DESC, s.id
  `).bind(workspaceId, agentId).all<Omit<SessionInfo, "live">>();
  return results.map(({ sessionId, agent, project, state, ...rest }) => ({
    sessionId, agent, project, state,
    live: state !== "ended" && now - rest.lastSeenAt < limits.sessionLiveSeconds * 1000,
    ...rest,
  }));
}

/** Deletes sessions that ended, or went quiet, long enough ago. Returns the count. */
export async function purgeSessions(db: D1Database, now = Date.now()): Promise<number> {
  const { meta } = await db.prepare(`
    DELETE FROM agent_sessions WHERE last_seen_at < ?1 OR (state = 'ended' AND last_seen_at < ?2)
  `).bind(now - limits.sessionPurgeAfterDays * dayMs, now - limits.endedSessionPurgeAfterDays * dayMs).run();
  return meta.changes;
}
