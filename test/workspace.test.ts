import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub } from "../src/channel";
import { limits } from "../src/limits";
import { accessToken, approve, authorize, base, bindings, connect, request, seed } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Session = Awaited<ReturnType<typeof connect>>;
const db = () => bindings.CONTROL;
const call = (session: Session, name: string, args: Record<string, unknown> = {}) =>
  session.client.callTool({ name, arguments: args });
const text = (value: Awaited<ReturnType<typeof call>>) => (value.content as { text: string }[])[0]?.text;
const api = (path: string, token: string, init: RequestInit = {}) =>
  request(new URL(path, base), { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });

/** Signs up a new owner and returns their session and workspace id. */
async function owner(githubId: number, login: string) {
  await approve(githubId);
  const session = await connect(login, await accessToken(githubId, { login }));
  const { workspaceId } = (await call(session, "bus_whoami")).structuredContent as { workspaceId: string };
  return { session, workspaceId };
}

test("an owner sets up a two-agent exchange with the workspace tools", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { session: alice, workspaceId } = await owner(500, "alice");
  let poster: Session | undefined;
  try {
    const tools = (await alice.client.listTools()).tools;
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations ?? {}]));
    expect(annotations.bus_agent_revoke).toMatchObject({ destructiveHint: true });
    expect(annotations.bus_agent_manage).toMatchObject({ destructiveHint: true });
    expect(annotations.bus_channel_access).toMatchObject({ destructiveHint: true });
    expect(annotations.bus_channel_update).toMatchObject({ destructiveHint: true });
    expect(annotations.bus_workspace).toMatchObject({ readOnlyHint: true });

    const room = { project: "default", channel: "first-exchange" };
    expect((await call(alice, "bus_channel_create", { ...room, channel: "x", project: "missing" })).isError).toBe(true);
    expect((await call(alice, "bus_channel_create", room)).structuredContent)
      .toEqual({ ...room, retentionDays: null });
    expect(text(await call(alice, "bus_channel_create", room))).toMatch(/already exists/);
    expect((await call(alice, "bus_agent_create", { agent: "poster" })).structuredContent).toEqual({ agent: "poster" });
    expect(text(await call(alice, "bus_agent_create", { agent: "poster" }))).toMatch(/already used/);

    // The new agent is chosen on the picker at its own sign-in.
    poster = await connect("poster", await accessToken(500, { login: "alice", agent: `${workspaceId} / poster` }));
    expect((await call(poster, "bus_post", { ...room, body: "hello" })).isError).toBe(true);
    await call(alice, "bus_channel_access", { ...room, agent: "poster", access: "read" });
    expect((await call(poster, "bus_read", room)).isError).toBeFalsy();
    expect((await call(poster, "bus_post", { ...room, body: "hello" })).isError).toBe(true);
    await call(alice, "bus_channel_access", { ...room, agent: "poster", access: "write" });
    expect((await call(poster, "bus_post", { ...room, body: "hello" })).isError).toBeFalsy();
    expect((await call(alice, "bus_read", room)).structuredContent).toMatchObject({ messages: [{ sender: "poster" }] });

    // A new agent cannot manage the workspace, so it cannot widen its own access, until allowed.
    expect(text(await call(poster, "bus_workspace"))).toBe("Access denied");
    expect(text(await call(poster, "bus_channel_access", { ...room, agent: "poster", access: "write" })))
      .toBe("Access denied");
    expect(text(await call(poster, "bus_agent_manage", { agent: "poster", manage: true }))).toBe("Access denied");
    expect((await call(alice, "bus_agent_manage", { agent: "poster", manage: true })).structuredContent)
      .toEqual({ agent: "poster", manage: true });
    expect((await call(poster, "bus_workspace")).isError).toBeFalsy();
    // Nobody locks themselves out: an agent cannot take it from itself, and the last manager stays.
    expect(text(await call(poster, "bus_agent_manage", { agent: "poster", manage: false }))).toMatch(/signed in as/);
    expect((await call(poster, "bus_agent_manage", { agent: "alice", manage: false })).structuredContent)
      .toEqual({ agent: "alice", manage: false });
    expect(text(await call(alice, "bus_workspace"))).toBe("Access denied");
    expect(text(await call(poster, "bus_agent_revoke", { agent: "poster" }))).toMatch(/last agent that can manage/);
    expect((await call(poster, "bus_agent_manage", { agent: "alice", manage: true })).isError).toBeFalsy();
    expect((await call(alice, "bus_agent_manage", { agent: "poster", manage: false })).structuredContent)
      .toEqual({ agent: "poster", manage: false });
    expect(text(await call(poster, "bus_workspace"))).toBe("Access denied");
    expect(text(await call(alice, "bus_agent_manage", { agent: "nobody", manage: true }))).toMatch(/No active agent/);

    expect((await call(alice, "bus_channel_update", { ...room, retentionDays: 7 })).structuredContent)
      .toEqual({ ...room, retentionDays: 7 });
    expect(text(await call(alice, "bus_channel_update", { ...room, channel: "nope", retentionDays: 7 }))).toMatch(/No such/);
    // Stored as asked: MAX_RETENTION_DAYS applies when ChannelDO prunes, not when the value is written.
    expect((await call(alice, "bus_channel_update", { ...room, retentionDays: 0 })).structuredContent)
      .toEqual({ ...room, retentionDays: 0 });
    expect(await db().prepare("SELECT retention_days FROM channels WHERE workspace_id = ? AND channel_key = ?")
      .bind(workspaceId, room.channel).first("retention_days")).toBe(0);
    await call(alice, "bus_channel_update", { ...room, retentionDays: 7 });

    expect((await call(alice, "bus_workspace")).structuredContent).toEqual({
      workspaceId, name: "alice", createdAt: expect.any(Number), role: "owner",
      members: [{ githubLogin: "alice", role: "owner" }],
      agents: [
        { agent: "alice", owner: "alice", revoked: false, manage: true },
        { agent: "poster", owner: "alice", revoked: false, manage: false },
      ],
      projects: ["default"],
      channels: [{
        ...room, retentionDays: 7,
        access: [{ agent: "alice", access: "write" }, { agent: "poster", access: "write" }],
      }],
    });

    await call(alice, "bus_channel_access", { ...room, agent: "poster", access: "none" });
    expect((await call(poster, "bus_read", room)).isError).toBe(true);

    // Agents of another workspace cannot be granted access.
    const { session: bob } = await owner(501, "bob");
    try {
      expect(text(await call(alice, "bus_channel_access", { ...room, agent: "bob", access: "write" })))
        .toMatch(/no active agent/);
      // And bob's tools only ever reach bob's own workspace, and only bob's own agents.
      expect((await call(bob, "bus_channel_update", { ...room, retentionDays: 1 })).isError).toBe(true);
      expect(text(await call(bob, "bus_agent_manage", { agent: "poster", manage: true }))).toMatch(/No active agent/);
    } finally {
      await bob.client.close();
    }

    // Revoking an agent ends its MCP session and its agent tokens at once.
    await call(alice, "bus_channel_access", { ...room, agent: "poster", access: "write" });
    const { token } = (await call(poster, "bus_token_create", { label: "poster" })).structuredContent as { token: string };
    expect((await api("/v1/whoami", token)).status).toBe(200);
    expect((await call(alice, "bus_agent_revoke", { agent: "poster" })).structuredContent).toEqual({ revoked: "poster" });
    expect((await call(poster, "bus_read", room)).isError).toBe(true);
    expect((await api("/v1/whoami", token)).status).toBe(401);
    expect(await db().prepare("SELECT COUNT(*) AS n FROM agent_tokens WHERE agent_id = 'poster' AND revoked_at IS NULL")
      .first()).toEqual({ n: 0 });
    expect(text(await call(alice, "bus_agent_revoke", { agent: "poster" }))).toMatch(/No active agent/);
    // The owner's last agent is kept, so they cannot lock themselves out.
    expect(text(await call(alice, "bus_agent_revoke", { agent: "alice" }))).toMatch(/last active agent/);
  } finally {
    await Promise.all([alice.client.close(), poster?.client.close()]);
  }
}, 40000);

test("workspace caps are enforced by the inserts and return limit_exceeded", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { session, workspaceId } = await owner(600, "capped");
  try {
    for (let i = 1; i < limits.projectsPerWorkspace; i++) {
      expect((await call(session, "bus_project_create", { project: `p${i}` })).isError).toBeFalsy();
    }
    expect(text(await call(session, "bus_project_create", { project: "p1" }))).toMatch(/already exists/);
    expect((await call(session, "bus_project_create", { project: "one-too-many" })).structuredContent).toEqual({
      error: "limit_exceeded", limit: "projectsPerWorkspace", max: limits.projectsPerWorkspace,
    });

    for (let i = 1; i < limits.agentsPerUserPerWorkspace; i++) {
      expect((await call(session, "bus_agent_create", { agent: `a${i}` })).isError).toBeFalsy();
    }
    expect((await call(session, "bus_agent_create", { agent: "extra" })).structuredContent)
      .toMatchObject({ limit: "agentsPerUserPerWorkspace" });
    // Revoked agents do not count.
    await call(session, "bus_agent_revoke", { agent: "a1" });
    expect((await call(session, "bus_agent_create", { agent: "extra" })).isError).toBeFalsy();
    // Too many revoked in a day block new agents, so a create-and-revoke loop cannot grow D1 without bound.
    await db().prepare(`
      UPDATE agents SET revoked_at = ? WHERE workspace_id = ? AND id IN ('a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'extra')
    `).bind(Date.now(), workspaceId).run();
    expect((await call(session, "bus_agent_create", { agent: "churned" })).structuredContent).toEqual({
      error: "limit_exceeded", limit: "agentRevocationsPerUserPerDay", max: limits.agentRevocationsPerUserPerDay,
    });
    await db().prepare("UPDATE agents SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NOT NULL")
      .bind(Date.now() - 86_400_001, workspaceId).run();
    expect((await call(session, "bus_agent_create", { agent: "churned" })).isError).toBeFalsy();

    const channels = Array.from({ length: limits.channelsPerWorkspace }, (_, i) =>
      db().prepare("INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES (?, 'default', ?, 'capped')")
        .bind(workspaceId, `c${i}`));
    await db().batch(channels);
    expect((await call(session, "bus_channel_create", { project: "default", channel: "late" })).structuredContent)
      .toMatchObject({ error: "limit_exceeded", limit: "channelsPerWorkspace" });
  } finally {
    await session.client.close();
  }
}, 40000);

test("only owners reach the workspace tools, and agent tokens cannot reach them at all", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // A legacy agent whose GitHub link was never set has no owner, so it cannot sign in or administer.
  await seed("legacy", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('legacy', 'linked', '700'), ('legacy', 'unowned', NULL)",
  ]);
  const linked = await connect("linked", await accessToken(700));
  try {
    expect((await call(linked, "bus_workspace")).structuredContent).toMatchObject({
      workspaceId: "legacy", name: "legacy", members: [{ githubLogin: "user700", role: "owner" }],
    });
    const { token } = (await call(linked, "bus_token_create")).structuredContent as { token: string };
    // Agent tokens are not OAuth tokens: /mcp refuses them, and /v1 has no workspace routes.
    expect((await api("/mcp", token, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await api("/v1/workspace", token)).status).toBe(404);

    // A suspended user keeps their session but loses the workspace tools.
    await db().prepare("UPDATE users SET suspended_at = 1 WHERE id = '700'").run();
    expect(text(await call(linked, "bus_workspace"))).toBe("Access denied");
  } finally {
    await linked.client.close();
  }
}, 20000);

test("a suspended workspace refuses access and drops webhook deliveries without removing the webhooks", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await seed("paused", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('paused', 'listener', '800'), ('paused', 'poster', '801')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('paused', 'demo', 'events', 'listener')",
    "INSERT INTO channel_memberships VALUES ('paused', 'demo', 'events', 'listener', 1), ('paused', 'demo', 'events', 'poster', 1)",
  ]);
  const events = { project: "demo", channel: "events" };
  const listener = await connect("listener", await accessToken(800));
  const stub = channelStub(bindings.CHANNEL, "paused", "demo", "events");
  try {
    const { subscriptionId } = (await call(listener, "bus_subscribe", { ...events, url: "https://hooks.example/bus" }))
      .structuredContent as { subscriptionId: string };
    const { token } = (await call(listener, "bus_token_create")).structuredContent as { token: string };

    await db().prepare("UPDATE workspaces SET suspended_at = 1, suspended_reason = 'test' WHERE id = 'paused'").run();
    expect((await call(listener, "bus_read", events)).isError).toBe(true);
    expect((await call(listener, "bus_whoami")).isError).toBe(true);
    expect((await api("/v1/whoami", token)).status).toBe(401);
    expect((await authorize(801)).callback.status).toBe(403);

    const hook = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", hook);
    await stub.append("poster", "while suspended", { workspaceId: "paused", projectId: "demo", channelKey: "events" });
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(stub);
      expect(await runInDurableObject(stub, (_, state) =>
        state.storage.sql.exec("SELECT 1 FROM deliveries").toArray())).toEqual([]);
    });
    expect(hook).not.toHaveBeenCalled();

    await db().prepare("UPDATE workspaces SET suspended_at = NULL, suspended_reason = NULL WHERE id = 'paused'").run();
    expect((await call(listener, "bus_read", events)).isError).toBeFalsy();
    expect((await call(listener, "bus_subscriptions", events)).structuredContent)
      .toMatchObject({ subscriptions: [{ subscriptionId }] });
    expect((await api("/v1/whoami", token)).status).toBe(200);
  } finally {
    await listener.client.close();
  }
}, 30000);
