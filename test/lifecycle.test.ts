import { createExecutionContext, createScheduledController, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub } from "../src/channel";
import { channelsPerRun, deleteChannel, type GrantApi, runPendingDeletions } from "../src/lifecycle";
import worker from "../src/index";
import {
  accessToken, approve, authorize, base, bindings, connect, request, requestWith, revokedGitHubTokens, seed,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Session = Awaited<ReturnType<typeof connect>>;
const db = () => bindings.CONTROL;
const call = (session: Session, name: string, args: Record<string, unknown> = {}) =>
  session.client.callTool({ name, arguments: args });
const text = (value: Awaited<ReturnType<typeof call>>) => (value.content as { text: string }[])[0]?.text;
const count = async (sql: string, ...values: unknown[]) =>
  (await db().prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...values).first<{ n: number }>())!.n;
const grants = async (userId: number) => (await bindings.OAUTH_KV.list({ prefix: `grant:${userId}:` })).keys.length;
const mcpStatus = async (token: string) => (await request(base, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
})).status;

async function cron() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), bindings, ctx);
  await waitOnExecutionContext(ctx);
}

/** Rows a channel's Durable Object still stores in its own tables, and its alarm. */
function channelStorage(workspaceId: string, project: string, channel: string) {
  return runInDurableObject(channelStub(bindings.CHANNEL, workspaceId, project, channel), async (_, state) => {
    const tables = state.storage.sql.exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'subscriptions', 'deliveries', 'meta')",
    ).toArray();
    const rows = tables.reduce((sum, { name }) =>
      sum + state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`).one().n, 0);
    return { rows, alarm: await state.storage.getAlarm() };
  });
}

/** Signs up a new owner and returns their session, MCP access token and workspace id. */
async function owner(githubId: number, login: string) {
  await approve(githubId);
  const token = await accessToken(githubId, { login });
  const session = await connect(login, token);
  const { workspaceId } = (await call(session, "bus_whoami")).structuredContent as { workspaceId: string };
  return { session, token, workspaceId };
}

test("sign-in revokes the GitHub token after looking up the user", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await approve(600);
  revokedGitHubTokens.length = 0;
  await accessToken(600, { login: "revoker" });
  expect(revokedGitHubTokens).toEqual([{
    method: "DELETE", authorization: `Basic ${btoa("test-id:test-secret")}`,
    body: JSON.stringify({ access_token: "test-upstream-token" }),
  }]);
});

test("bus_workspace_delete cuts access at once, and the cron erases everything", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { session, token, workspaceId } = await owner(610, "leaving");
  const room = { project: "default", channel: "room" };
  let agentToken: string;
  try {
    const tools = (await session.client.listTools()).tools;
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations ?? {}]));
    expect(annotations.bus_workspace_delete).toMatchObject({ destructiveHint: true });
    expect(annotations.bus_account_delete).toMatchObject({ destructiveHint: true });

    await call(session, "bus_channel_create", room);
    await call(session, "bus_post", { ...room, body: "goodbye" });
    await call(session, "bus_subscribe", { ...room, url: "https://hooks.example/bus" });
    agentToken = ((await call(session, "bus_token_create", { label: "watcher" })).structuredContent as { token: string }).token;
    expect((await channelStorage(workspaceId, room.project, room.channel)).rows).toBeGreaterThan(0);
    expect((await request(new URL("/v1/sessions/s-1", base), {
      method: "PUT", headers: { Authorization: `Bearer ${agentToken}` }, body: JSON.stringify({ project: "website", state: "idle" }),
    })).status).toBe(204);
    expect(await count("agent_sessions WHERE workspace_id = ?", workspaceId)).toBe(1);

    expect(text(await call(session, "bus_workspace_delete", { confirm: "someone-else" }))).toMatch(/confirm/);
    expect((await call(session, "bus_whoami")).isError).toBeFalsy();
    expect((await call(session, "bus_workspace_delete", { confirm: workspaceId })).structuredContent)
      .toEqual({ deleted: workspaceId });
    // Access stops before the data is erased.
    expect((await call(session, "bus_whoami")).isError).toBe(true);
    expect((await call(session, "bus_read", room)).isError).toBe(true);
  } finally {
    await session.client.close();
  }
  expect((await request(new URL("/v1/whoami", base), { headers: { Authorization: `Bearer ${agentToken}` } })).status).toBe(401);
  expect(await grants(610)).toBe(1);
  expect(await mcpStatus(token)).not.toBe(401);
  // Sign-in finds no active agent until the workspace is erased.
  expect((await authorize(610, { login: "leaving" })).callback.status).toBe(403);

  await cron();
  for (const table of ["agents", "agent_sessions", "agent_tokens", "projects", "channels", "channel_memberships", "workspace_members"]) {
    expect(await count(`${table} WHERE workspace_id = ?`, workspaceId), table).toBe(0);
  }
  expect(await count("workspaces WHERE id = ?", workspaceId)).toBe(0);
  // The user had nothing else, so the users row goes too; the operator's approval is kept.
  expect(await count("users WHERE id = '610'")).toBe(0);
  expect(await count("signup_requests WHERE user_id = '610'")).toBe(1);
  expect(await channelStorage(workspaceId, room.project, room.channel)).toEqual({ rows: 0, alarm: null });
  expect(await grants(610)).toBe(0);
  expect(await mcpStatus(token)).toBe(401);
}, 30000);

test("bus_account_delete deletes owned workspaces, links elsewhere, the approval and every sign-in", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { session, token, workspaceId } = await owner(620, "quitter");
  // The same person also has an agent in a workspace someone else owns.
  await seed("shared", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('shared', 'lead', '621')",
    "INSERT INTO agents (workspace_id, id, owner_user_id) VALUES ('shared', 'helper', '620')",
    "INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('shared', '620', 'member', 1)",
    "INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at) VALUES ('helper-token', 'shared', 'helper', 9999999999999)",
    "INSERT INTO agent_sessions (workspace_id, agent_id, id, project, state, started_at, last_seen_at) VALUES ('shared', 'helper', 's-1', 'website', 'idle', 1, 1)",
  ]);
  expect(await mcpStatus(token)).not.toBe(401);
  try {
    expect((await call(session, "bus_account_delete", { confirm: "yes" })).isError).toBe(true);
    expect((await call(session, "bus_account_delete", { confirm: "delete my account" })).structuredContent)
      .toEqual({ deletedWorkspaces: 1, revokedSignIns: 1 });
  } finally {
    await session.client.close();
  }
  // Sign-ins are revoked at once.
  expect(await grants(620)).toBe(0);
  expect(await mcpStatus(token)).toBe(401);
  expect(await count("workspaces WHERE id = ? AND deleted_at IS NOT NULL", workspaceId)).toBe(1);
  expect(await db().prepare("SELECT owner_user_id AS owner, revoked_at IS NOT NULL AS revoked FROM agents WHERE id = 'helper'")
    .first()).toEqual({ owner: null, revoked: 1 });
  expect(await count("agent_tokens WHERE id = 'helper-token' AND revoked_at IS NOT NULL")).toBe(1);
  expect(await count("agent_sessions WHERE workspace_id = 'shared'")).toBe(0);
  expect(await count("workspace_members WHERE user_id = '620' AND workspace_id = 'shared'")).toBe(0);
  expect(await count("signup_requests WHERE user_id = '620'")).toBe(0);
  // The other workspace and its owner are untouched.
  expect(await count("agents WHERE workspace_id = 'shared' AND id = 'lead' AND revoked_at IS NULL")).toBe(1);

  await cron();
  expect(await count("users WHERE id = '620'")).toBe(0);
  expect(await count("workspaces WHERE id = ?", workspaceId)).toBe(0);
  // Without the approval, invite mode refuses a new sign-up.
  const again = await authorize(620, { login: "quitter" });
  expect(again.callback.status).toBe(403);
  expect(await again.callback.text()).toMatch(/invite-only/);
}, 30000);

test("deletion runs in bounded batches and resumes where it stopped", async () => {
  const channels = channelsPerRun + 5;
  await seed("big", [
    "INSERT INTO agents (workspace_id, id) VALUES ('big', 'owner')",
    `INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ${
      Array.from({ length: channels }, (_, i) => `('big', 'demo', 'c${i}', 'owner')`).join(", ")}`,
    "INSERT INTO channel_memberships SELECT workspace_id, project_id, channel_key, owner_id, 1 FROM channels WHERE workspace_id = 'big'",
    "UPDATE workspaces SET deleted_at = 1 WHERE id = 'big'",
  ]);
  await channelStub(bindings.CHANNEL, "big", "demo", "c0").append("owner", "hello");
  const revoked: string[] = [];
  const api: GrantApi = {
    listUserGrants: async () => ({ items: [] }),
    revokeGrant: async (id) => { revoked.push(id); },
  };
  const env = { CONTROL: db(), CHANNEL: bindings.CHANNEL };

  expect(await runPendingDeletions(env, api)).toEqual({ channels: channelsPerRun, workspaces: 0, failed: 0 });
  expect(await count("channels WHERE workspace_id = 'big'")).toBe(5);
  expect(await count("workspaces WHERE id = 'big'")).toBe(1);
  expect(await runPendingDeletions(env, api)).toEqual({ channels: 5, workspaces: 1, failed: 0 });
  expect(await count("workspaces WHERE id = 'big'")).toBe(0);
  expect(await count("agents WHERE workspace_id = 'big'")).toBe(0);
  expect(await runPendingDeletions(env, api)).toEqual({ channels: 0, workspaces: 0, failed: 0 });
  expect(await channelStorage("big", "demo", "c0")).toEqual({ rows: 0, alarm: null });
  // Purging again is harmless.
  await channelStub(bindings.CHANNEL, "big", "demo", "c0").purge();
});

test("an owner deletes a channel at once, and its name can be used again without losing messages", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await approve(660);
  const owner = await connect("tidy", await accessToken(660, { login: "tidy" }));
  await approve(661);
  const stranger = await connect("stranger", await accessToken(661, { login: "stranger" }));
  let helper: Session | undefined;
  try {
    const { workspaceId } = (await call(owner, "bus_whoami")).structuredContent as { workspaceId: string };
    const old = { project: "default", channel: "old" };
    const kept = { project: "default", channel: "kept" };
    for (const channel of [old, kept]) {
      await call(owner, "bus_channel_create", channel);
      await call(owner, "bus_post", { ...channel, body: "one" });
      await call(owner, "bus_post", { ...channel, body: "two" });
    }
    await call(owner, "bus_agent_create", { agent: "helper" });
    await call(owner, "bus_channel_access", { ...old, agent: "helper", access: "write" });
    helper = await connect("helper", await accessToken(660, { login: "tidy", agent: `${workspaceId} / helper` }));
    expect((await call(helper, "bus_subscribe", { ...old, url: "https://hooks.example/bus" })).isError).toBeFalsy();

    // Marked as destructive, and only for an agent that can manage this workspace.
    const { tools } = await owner.client.listTools();
    expect(tools.find(({ name }) => name === "bus_channel_delete")?.annotations).toMatchObject({ destructiveHint: true });
    expect(text(await call(helper, "bus_channel_delete", old))).toBe("Access denied");
    expect(text(await call(stranger, "bus_channel_delete", old))).toBe("No such channel");
    expect((await call(helper, "bus_read", old)).structuredContent).toMatchObject({ cursor: 2 });

    // Someone waiting on it is refused straight away instead of being left to time out.
    const waiting = call(helper, "bus_wait", { ...old, cursor: 2 });
    const stub = channelStub(bindings.CHANNEL, workspaceId, old.project, old.channel);
    await vi.waitFor(async () => expect(
      await runInDurableObject(stub, (_, state) => state.getWebSockets().length)).toBe(1), { timeout: 5000 });
    expect((await call(owner, "bus_channel_delete", old)).structuredContent).toEqual({ deleted: old });
    expect(text(await waiting)).toBe("Access denied");
    expect(text(await call(owner, "bus_read", old))).toBe("Access denied");
    expect(await count("channels WHERE workspace_id = ? AND channel_key = 'old'", workspaceId)).toBe(0);
    expect(await count("channel_memberships WHERE workspace_id = ? AND channel_key = 'old'", workspaceId)).toBe(0);
    expect(await runInDurableObject(stub, async (_, state) => ({
      rows: ["messages", "subscriptions", "deliveries"].flatMap((table) =>
        state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()),
      meta: state.storage.sql.exec("SELECT key, value FROM meta").toArray(),
      alarm: await state.storage.getAlarm(),
    }))).toEqual({ rows: [], meta: [{ key: "prunedThrough", value: "2" }], alarm: null });
    expect(text(await call(owner, "bus_channel_delete", old))).toBe("No such channel");
    expect((await call(owner, "bus_read", kept)).structuredContent).toMatchObject({ messages: [{ id: 1 }, { id: 2 }] });

    // The same name reaches the same object: it works at once, only its new owner can use it, and a
    // reader still holding the old cursor sees the next message.
    expect((await call(owner, "bus_channel_create", old)).isError).toBeFalsy();
    expect((await call(helper, "bus_read", old)).isError).toBe(true);
    expect((await call(owner, "bus_post", { ...old, body: "three" })).structuredContent).toMatchObject({ id: 3 });
    expect((await call(owner, "bus_read", { ...old, cursor: 2 })).structuredContent)
      .toMatchObject({ messages: [{ id: 3, body: "three" }], cursor: 3 });
  } finally {
    await Promise.all([owner.client.close(), stranger.client.close(), helper?.client.close()]);
  }
}, 40000);

test("a channel deletion that fails part-way leaves nobody with access and can be finished", async () => {
  await seed("partial", [
    "INSERT INTO agents (workspace_id, id) VALUES ('partial', 'owner')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('partial', 'demo', 'room', 'owner')",
    "INSERT INTO channel_memberships VALUES ('partial', 'demo', 'room', 'owner', 1)",
  ]);
  await channelStub(bindings.CHANNEL, "partial", "demo", "room").append("owner", "hello");
  const broken = {
    idFromName: (name: string) => bindings.CHANNEL.idFromName(name),
    get: () => ({ purge: async () => { throw new Error("storage down"); } }),
  } as unknown as typeof bindings.CHANNEL;
  await expect(deleteChannel({ CONTROL: db(), CHANNEL: broken }, "partial", "demo", "room")).rejects.toThrow("storage down");
  expect(await count("channel_memberships WHERE workspace_id = 'partial'")).toBe(0);
  expect(await count("channels WHERE workspace_id = 'partial'")).toBe(1);

  const env = { CONTROL: db(), CHANNEL: bindings.CHANNEL };
  expect(await deleteChannel(env, "partial", "demo", "room")).toBe(true);
  expect(await count("channels WHERE workspace_id = 'partial'")).toBe(0);
  expect(await deleteChannel(env, "partial", "demo", "room")).toBe(false);
});

test("a failing workspace is logged and skipped, and the ones behind it are still erased", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await seed("stuck", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('stuck', 'owner', '640')",
    "UPDATE workspaces SET deleted_at = 1 WHERE id = 'stuck'",
  ]);
  await seed("behind", [
    "INSERT INTO agents (workspace_id, id) VALUES ('behind', 'owner')",
    "UPDATE workspaces SET deleted_at = 2 WHERE id = 'behind'",
  ]);
  const api: GrantApi = {
    listUserGrants: async (userId) => { if (userId === "640") throw new Error("kv down"); return { items: [] }; },
    revokeGrant: async () => {},
  };
  const env = { CONTROL: db(), CHANNEL: bindings.CHANNEL };
  expect(await runPendingDeletions(env, api)).toEqual({ channels: 0, workspaces: 1, failed: 1 });
  expect(await count("workspaces WHERE id = 'stuck'")).toBe(1);
  expect(await count("workspaces WHERE id = 'behind'")).toBe(0);
  const logged = JSON.stringify(error.mock.calls);
  expect(logged).toContain("workspace_purge");
  expect(logged).toContain('"workspaceId":"stuck"');
  expect(logged).not.toContain("kv down");
});

test("a suspended user's row survives erasure, so they cannot sign up again", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { session, workspaceId } = await owner(650, "banned");
  try {
    await call(session, "bus_workspace_delete", { confirm: workspaceId });
  } finally {
    await session.client.close();
  }
  await db().prepare("UPDATE users SET suspended_at = 1 WHERE id = '650'").run();
  await cron();
  expect(await count("workspaces WHERE id = ?", workspaceId)).toBe(0);
  expect(await count("users WHERE id = '650' AND suspended_at IS NOT NULL")).toBe(1);
  const again = await authorize(650, { login: "banned" });
  expect(again.callback.status).toBe(403);
  expect(await again.callback.text()).toMatch(/suspended/);
}, 30000);

test("legal pages are off by default; LEGAL_PAGES serves them, links them and records the terms version", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect((await request(new URL("/privacy", base))).status).toBe(404);
  expect((await request(new URL("/terms", base))).status).toBe(404);

  const send = requestWith({ LEGAL_PAGES: "1", LEGAL_OPERATOR: "Example Operator" });
  for (const path of ["/privacy", "/terms"]) {
    const page = await send(new URL(path, base));
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    const body = await page.text();
    expect(body).toContain("Example Operator");
    expect(body).toContain("privacy@localhost");
    expect(body).not.toMatch(/\{\{|<!--/);
  }
  expect((await send(new URL("/terms", base), { method: "POST" })).status).toBe(404);

  // Sign-up records the terms version only when the pages are on.
  await approve(630);
  await approve(631);
  const linked = await authorize(630, { login: "agreeing", send });
  expect(linked.callback.status).toBe(302);
  const unlinked = await authorize(631, { login: "unaware" });
  expect(unlinked.callback.status).toBe(302);
  const version = (await (await send(new URL("/terms", base))).text()).match(/^Version: (\S+)/m)?.[1];
  expect(version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(await db().prepare("SELECT id, terms_version AS terms FROM users WHERE id IN ('630', '631') ORDER BY id").all())
    .toMatchObject({ results: [{ id: "630", terms: version }, { id: "631", terms: null }] });
}, 20000);

test("the consent page links the legal pages only when they are on", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const consent = async (send: typeof fetch) => {
    const registration = await send(new URL("/register", base), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:4000/callback"], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = await registration.json<{ client_id: string }>();
    const url = new URL("/authorize", base);
    url.search = new URLSearchParams({
      client_id, redirect_uri: "http://localhost:4000/callback", response_type: "code", state: "s",
      resource: base.href, code_challenge: "a".repeat(43), code_challenge_method: "S256",
    }).toString();
    return (await send(url)).text();
  };
  expect(await consent(request)).not.toContain('href="/terms"');
  const html = await consent(requestWith({ LEGAL_PAGES: "1" }));
  expect(html).toContain('<a href="/terms">Terms</a>');
  expect(html).toContain('<a href="/privacy">Privacy note</a>');
});
