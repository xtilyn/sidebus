import type { Identity } from "./control";
import { limits } from "./limits";

// Agent tokens let scripts and background commands use the HTTP API without a browser sign-in.
// Only the SHA-256 digest of a token is stored, as agent_tokens.id.

const tokenPattern = /^bus_[a-f0-9]{64}$/;
const dayMs = 86_400_000;

/** read: GET only. status: also report the agent's sessions. full: also post messages. */
export const tokenScopes = ["read", "status", "full"] as const;
export type TokenScope = typeof tokenScopes[number];
export type TokenInfo = { tokenId: string; label: string; scope: TokenScope; createdAt: number; expiresAt: number };

function hex(bytes: ArrayBuffer | Uint8Array) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(token: string) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

/** The public id of a token: the first 16 hex characters of its digest. */
const publicId = (id: string) => id.slice(0, 16);

export async function createToken(
  db: D1Database, identity: Identity, label: string, ttlDays: number, scope: TokenScope = "full",
): Promise<(TokenInfo & { token: string }) | { exceeded: "tokensPerAgent" | "tokensPerAgentPerDay" }> {
  const now = Date.now();
  const token = `bus_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  const id = await digest(token);
  const expiresAt = now + ttlDays * 86_400_000;
  // One statement counts and inserts, so parallel calls cannot both pass the caps. Revoked tokens
  // stay until purged, so the daily cap bounds how many rows a create-and-revoke loop can add.
  const { meta } = await db.prepare(`
    INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at, label, created_at, scope)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?10
    WHERE (
      SELECT COUNT(*) FROM agent_tokens
      WHERE workspace_id = ?2 AND agent_id = ?3 AND revoked_at IS NULL AND expires_at > ?6
    ) < ?7 AND (
      SELECT COUNT(*) FROM agent_tokens WHERE workspace_id = ?2 AND agent_id = ?3 AND created_at > ?6 - ?9
    ) < ?8
  `).bind(id, identity.workspaceId, identity.agentId, expiresAt, label, now, limits.tokensPerAgent,
    limits.tokensPerAgentPerDay, dayMs, scope).run();
  if (meta.changes === 0) {
    const { today } = await db.prepare(`
      SELECT COUNT(*) AS today FROM agent_tokens WHERE workspace_id = ? AND agent_id = ? AND created_at > ?
    `).bind(identity.workspaceId, identity.agentId, now - dayMs).first<{ today: number }>() ?? { today: 0 };
    return { exceeded: today >= limits.tokensPerAgentPerDay ? "tokensPerAgentPerDay" : "tokensPerAgent" };
  }
  return { token, tokenId: publicId(id), label, scope, createdAt: now, expiresAt };
}

/** Deletes tokens that were revoked or expired more than tokenPurgeAfterDays ago. Returns the count. */
export async function purgeTokens(db: D1Database, now = Date.now()): Promise<number> {
  const { meta } = await db.prepare(`
    DELETE FROM agent_tokens WHERE COALESCE(revoked_at, expires_at) < ?
  `).bind(now - limits.tokenPurgeAfterDays * 86_400_000).run();
  return meta.changes;
}

export async function identityForToken(
  db: D1Database, token: string,
): Promise<(Identity & { scope: TokenScope }) | null> {
  if (!tokenPattern.test(token)) return null;
  return db.prepare(`
    SELECT t.workspace_id AS workspaceId, t.agent_id AS agentId, t.scope
    FROM agent_tokens t
    JOIN agents a ON a.workspace_id = t.workspace_id AND a.id = t.agent_id
    JOIN workspaces w ON w.id = t.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE t.id = ? AND t.revoked_at IS NULL AND t.expires_at > ? AND a.revoked_at IS NULL
  `).bind(await digest(token), Date.now()).first<Identity & { scope: TokenScope }>();
}

export async function listTokens(db: D1Database, identity: Identity): Promise<TokenInfo[]> {
  const { results } = await db.prepare(`
    SELECT id, label, scope, created_at AS createdAt, expires_at AS expiresAt FROM agent_tokens
    WHERE workspace_id = ? AND agent_id = ? AND revoked_at IS NULL AND expires_at > ?
    ORDER BY created_at
  `).bind(identity.workspaceId, identity.agentId, Date.now())
    .all<Omit<TokenInfo, "tokenId"> & { id: string }>();
  return results.map(({ id, ...rest }) => ({ tokenId: publicId(id), ...rest }));
}

/** Revokes a token by its value, for a holder that gives it up, such as a browser signing out. */
export async function revokeTokenValue(db: D1Database, token: string): Promise<void> {
  await db.prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .bind(Date.now(), await digest(token)).run();
}

export async function revokeToken(db: D1Database, identity: Identity, tokenId: string): Promise<boolean> {
  const { meta } = await db.prepare(`
    UPDATE agent_tokens SET revoked_at = ?
    WHERE substr(id, 1, 16) = ? AND workspace_id = ? AND agent_id = ? AND revoked_at IS NULL
  `).bind(Date.now(), tokenId, identity.workspaceId, identity.agentId).run();
  return meta.changes > 0;
}
