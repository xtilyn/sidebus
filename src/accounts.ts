import type { Identity } from "./control";
import { type LegalEnv, legalPagesOn, termsVersion } from "./legal";

// Sign-in and sign-up. A user is a GitHub account (users.id is the numeric GitHub id); an agent is
// owned by one user. A user's first allowed sign-in creates a personal workspace, a 'default'
// project and an agent in one D1 batch, so a failure never leaves a workspace without its owner.

export type SignupMode = "invite" | "waitlist" | "open";

export type AccountsEnv = LegalEnv & { SIGNUP_MODE?: string; MIN_GITHUB_ACCOUNT_AGE_DAYS?: string };

export type GitHubUser = { id: string; login: string; createdAt: number | null };

export type SignInRefusal = "user_suspended" | "invite_only" | "waitlisted" | "account_too_new" | "no_agent_identity";

export type SignInResult =
  | { agents: Identity[]; created?: Identity }
  | { refused: SignInRefusal };

const dayMs = 86_400_000;
const defaultMinAgeDays = 30;

/** SIGNUP_MODE: invite (the default), waitlist or open. Anything else falls back to invite. */
export function signupMode(value: string | undefined): SignupMode {
  const mode = value?.trim() || "invite";
  if (mode === "invite" || mode === "waitlist" || mode === "open") return mode;
  console.warn(`Ignoring SIGNUP_MODE=${JSON.stringify(value)}; sign-up is invite-only`);
  return "invite";
}

/** MIN_GITHUB_ACCOUNT_AGE_DAYS: a whole number of days, 30 when empty or invalid. */
export function minAccountAgeDays(value: string | undefined): number {
  const text = value?.trim() ?? "";
  if (text === "") return defaultMinAgeDays;
  const days = Number(text);
  if (Number.isSafeInteger(days) && days >= 0) return days;
  console.warn(`Ignoring MIN_GITHUB_ACCOUNT_AGE_DAYS=${JSON.stringify(value)}; using ${defaultMinAgeDays}`);
  return defaultMinAgeDays;
}

/** A GitHub login as an agent id. Logins already match the key pattern; this is defence in depth. */
export function agentIdFor(login: string): string {
  const id = login.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "").slice(0, 128);
  return id || "agent";
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (n) =>
  n.toString(16).padStart(2, "0")).join("");

/**
 * The active agents a user may sign in as: owned by the user, in a workspace the user is still a
 * member of, and not suspended or deleted. Pass `only` to check one agent, as the picker does.
 */
export async function agentsForUser(db: D1Database, userId: string, only?: Identity): Promise<Identity[]> {
  const { results } = await db.prepare(`
    SELECT a.workspace_id AS workspaceId, a.id AS agentId
    FROM agents a
    JOIN workspace_members m ON m.workspace_id = a.workspace_id AND m.user_id = a.owner_user_id
    JOIN users u ON u.id = m.user_id AND u.suspended_at IS NULL
    JOIN workspaces w ON w.id = a.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE a.owner_user_id = ?1 AND a.revoked_at IS NULL
      AND (?2 IS NULL OR (a.workspace_id = ?2 AND a.id = ?3))
    ORDER BY a.workspace_id, a.id
  `).bind(userId, only?.workspaceId ?? null, only?.agentId ?? null).all<Identity>();
  return results;
}

/**
 * The user who owns the agent's workspace, if the agent may run workspace tools: the agent is
 * active and may manage, its owner holds the owner role and is not suspended, and the workspace is
 * not suspended.
 */
export async function workspaceOwner(db: D1Database, identity: Identity): Promise<string | null> {
  const row = await db.prepare(`
    SELECT m.user_id AS userId
    FROM agents a
    JOIN workspace_members m ON m.workspace_id = a.workspace_id AND m.user_id = a.owner_user_id AND m.role = 'owner'
    JOIN users u ON u.id = m.user_id AND u.suspended_at IS NULL
    JOIN workspaces w ON w.id = a.workspace_id AND w.suspended_at IS NULL AND w.deleted_at IS NULL
    WHERE a.workspace_id = ? AND a.id = ? AND a.revoked_at IS NULL AND a.can_manage = 1
  `).bind(identity.workspaceId, identity.agentId).first<{ userId: string }>();
  return row?.userId ?? null;
}

/** Records a GitHub sign-in, signs the user up when SIGNUP_MODE allows it, and lists their agents. */
export async function signIn(db: D1Database, env: AccountsEnv, user: GitHubUser, now = Date.now()): Promise<SignInResult> {
  const [account, membership] = await db.batch([
    db.prepare("SELECT suspended_at AS suspendedAt FROM users WHERE id = ?").bind(user.id),
    db.prepare("SELECT 1 FROM workspace_members WHERE user_id = ? LIMIT 1").bind(user.id),
  ]);
  const existing = account.results[0] as { suspendedAt: number | null } | undefined;
  if (existing?.suspendedAt != null) return { refused: "user_suspended" };
  if (existing) await db.prepare("UPDATE users SET github_login = ? WHERE id = ?").bind(user.login, user.id).run();

  let created: Identity | undefined;
  if (membership.results.length === 0) {
    const refusal = await signupRefusal(db, env, user, now);
    if (refusal) return { refused: refusal };
    // The consent page links the terms only when they are served, so only then is a version recorded.
    created = await createPersonalWorkspace(db, user, now, legalPagesOn(env) ? termsVersion : null);
  }
  const agents = await agentsForUser(db, user.id);
  return agents.length ? { agents, created } : { refused: "no_agent_identity" };
}

/** Why a new user may not sign up, or null when SIGNUP_MODE allows it. An operator's approval always allows it. */
async function signupRefusal(
  db: D1Database, env: AccountsEnv, user: GitHubUser, now: number,
): Promise<SignInRefusal | null> {
  const request = await db.prepare(
    "SELECT approved_at AS approvedAt FROM signup_requests WHERE user_id = ?",
  ).bind(user.id).first<{ approvedAt: number | null }>();
  if (request?.approvedAt != null) return null;
  const mode = signupMode(env.SIGNUP_MODE);
  if (mode === "invite") return "invite_only";
  if (mode === "waitlist") {
    await db.prepare(`
      INSERT INTO signup_requests (user_id, github_login, requested_at) VALUES (?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET github_login = excluded.github_login
    `).bind(user.id, user.login, now).run();
    return "waitlisted";
  }
  // Open sign-up: throwaway GitHub accounts are refused by age. An unknown age counts as too new.
  const minAge = minAccountAgeDays(env.MIN_GITHUB_ACCOUNT_AGE_DAYS) * dayMs;
  return user.createdAt !== null && now - user.createdAt >= minAge ? null : "account_too_new";
}

async function createPersonalWorkspace(
  db: D1Database, user: GitHubUser, now: number, terms: string | null,
): Promise<Identity | undefined> {
  const workspaceId = `ws_${randomHex(8)}`;
  const agentId = agentIdFor(user.login);
  // Two first sign-ins can race. The workspace insert is skipped if the user already became a
  // member, and every later statement is skipped unless this batch's workspace exists, so the
  // loser of the race creates nothing.
  const ours = "EXISTS (SELECT 1 FROM workspaces WHERE id = ?1)";
  const [workspace] = await db.batch([
    db.prepare(`
      INSERT INTO workspaces (id, name, created_at) SELECT ?1, ?2, ?3
      WHERE NOT EXISTS (SELECT 1 FROM workspace_members WHERE user_id = ?4)
    `).bind(workspaceId, user.login, now, user.id),
    db.prepare(`
      INSERT INTO users (id, github_login, created_at, terms_version) SELECT ?4, ?2, ?3, ?5 WHERE ${ours}
      ON CONFLICT (id) DO UPDATE SET github_login = excluded.github_login,
        terms_version = COALESCE(excluded.terms_version, users.terms_version)
    `).bind(workspaceId, user.login, now, user.id, terms),
    db.prepare(`
      INSERT INTO workspace_members (workspace_id, user_id, role, created_at) SELECT ?1, ?2, 'owner', ?3 WHERE ${ours}
    `).bind(workspaceId, user.id, now),
    db.prepare(`INSERT INTO projects (workspace_id, id) SELECT ?1, 'default' WHERE ${ours}`).bind(workspaceId),
    db.prepare(`
      INSERT INTO agents (workspace_id, id, owner_user_id, can_manage) SELECT ?1, ?2, ?3, 1 WHERE ${ours}
    `).bind(workspaceId, agentId, user.id),
  ]);
  return workspace.meta.changes > 0 ? { workspaceId, agentId } : undefined;
}
