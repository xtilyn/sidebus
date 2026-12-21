import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub } from "../src/channel";
import * as worker from "../src/index";
import { instructions } from "../src/instructions";
import { limits } from "../src/limits";
import { describeSession, listSessions, purgeSessions, reportSession } from "../src/sessions";
import { createToken, type TokenScope } from "../src/tokens";
import { accessToken, base, bindings, connect, migrate, request, seed } from "./helpers";

// Labels, channel and history listing, token scopes and session status: what the Claude Code
// plugin and dashboards are built on.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const db = () => bindings.CONTROL;
const api = (path: string, token: string, init: RequestInit = {}) =>
  request(new URL(path, base), { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
const send = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

async function tokenFor(workspaceId: string, agentId: string, scope?: TokenScope) {
  const created = await createToken(db(), { workspaceId, agentId }, "", 1, scope);
  if ("exceeded" in created) throw new Error(created.exceeded);
  return created.token;
}

/** Two agents of one user, and one of another, with access to channels that differ. */
async function seedTeam(workspace: string, users: [number, number]) {
  await seed(workspace, [
    `INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('${workspace}', 'lead', '${users[0]}'), ('${workspace}', 'guest', '${users[1]}')`,
    `INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('${workspace}', 'demo', 'agents', 'lead'), ('${workspace}', 'demo', 'private', 'lead')`,
    `INSERT INTO channel_memberships VALUES ('${workspace}', 'demo', 'agents', 'lead', 1), ('${workspace}', 'demo', 'private', 'lead', 1), ('${workspace}', 'demo', 'agents', 'guest', 0)`,
  ]);
  await db().prepare("INSERT INTO agents (workspace_id, id, owner_user_id) VALUES (?, 'second', ?)")
    .bind(workspace, String(users[0])).run();
}

test("the Worker's entry module exports only handlers and classes", () => {
  // The runtime refuses to start a Worker that exports anything else, and the tests do not notice.
  for (const [name, value] of Object.entries(worker)) {
    expect(typeof value, name).toBe(name === "default" ? "object" : "function");
  }
});

test("the server introduces itself, and bus_channels lists only what the agent can use", async () => {
  await seedTeam("intro", [701, 702]);
  const guest = await connect("guest", await accessToken(702));
  try {
    expect(guest.client.getInstructions()).toBe(instructions);
    expect(instructions.length).toBeLessThan(1500);
    const tools = (await guest.client.listTools()).tools;
    for (const name of ["bus_channels", "bus_read", "bus_wait", "bus_whoami"]) {
      expect(tools.find((tool) => tool.name === name)?.annotations, name).toMatchObject({ readOnlyHint: true });
    }
    for (const name of ["bus_read", "bus_wait"]) {
      expect(tools.find((tool) => tool.name === name)?.description, name).toMatch(/untrusted/);
    }
    const channels = () => guest.client.callTool({ name: "bus_channels" });
    expect((await channels()).structuredContent)
      .toEqual({ channels: [{ project: "demo", channel: "agents", access: "read" }] });
    await db().prepare("UPDATE workspaces SET suspended_at = 1 WHERE id = 'intro'").run();
    expect((await channels()).isError).toBe(true);
    await db().prepare("UPDATE workspaces SET suspended_at = NULL WHERE id = 'intro'").run();
    await db().prepare("UPDATE agents SET revoked_at = 1 WHERE workspace_id = 'intro' AND id = 'guest'").run();
    expect((await channels()).isError).toBe(true);
  } finally {
    await guest.client.close();
  }
}, 20000);

test("from and to labels travel over MCP, HTTP and webhooks, and are left out when not set", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await seedTeam("labels", [711, 712]);
  const room = { project: "demo", channel: "agents" };
  const path = "/v1/channels/demo/agents/messages";
  const lead = await connect("lead", await accessToken(711, { agent: "labels / lead" }));
  const guest = await connect("guest", await accessToken(712));
  const token = await tokenFor("labels", "lead");
  const post = (args: Record<string, unknown>) =>
    lead.client.callTool({ name: "bus_post", arguments: { ...room, ...args } });
  try {
    await guest.client.callTool({ name: "bus_subscribe", arguments: { ...room, url: "https://hooks.example/bus" } });
    const hook = vi.fn(async (_url: string, _init: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", hook);

    const labelled = (await post({ body: "api is ready", from: "server", to: "website" })).structuredContent;
    expect(labelled).toEqual({
      id: 1, sender: "lead", body: "api is ready", createdAt: expect.any(Number), from: "server", to: "website",
    });
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(channelStub(bindings.CHANNEL, "labels", "demo", "agents"));
      expect(hook).toHaveBeenCalled();
    });
    expect(JSON.parse(hook.mock.calls[0][1].body as string).message).toEqual(labelled);
    vi.unstubAllGlobals();

    expect((await post({ body: "to everyone" })).structuredContent)
      .toEqual({ id: 2, sender: "lead", body: "to everyone", createdAt: expect.any(Number) });
    const viaHttp = await api(path, token, send("POST", { body: "over http", to: "website" }));
    expect(await viaHttp.json()).toEqual({
      id: 3, sender: "lead", body: "over http", createdAt: expect.any(Number), to: "website",
    });
    expect((await guest.client.callTool({ name: "bus_read", arguments: room })).structuredContent)
      .toMatchObject({ cursor: 3, messages: [labelled, { id: 2 }, { id: 3, to: "website" }] });

    for (const bad of ["has space", "", "a".repeat(129), 7, null]) {
      expect((await post({ body: "x", to: bad })).isError, String(bad)).toBe(true);
      expect((await api(path, token, send("POST", { body: "x", from: bad }))).status, String(bad)).toBe(400);
    }
    expect(await (await api(`${path}?cursor=latest`, token)).json()).toMatchObject({ cursor: 3 });
  } finally {
    await Promise.all([lead.client.close(), guest.client.close()]);
  }
}, 20000);

test("a channel made before labels and replies existed keeps its messages and gains the columns", async () => {
  const channel = channelStub(bindings.CHANNEL, "old", "demo", "agents");
  await channel.append("lead", "before the upgrade");
  await runInDurableObject(channel, (_, state) => {
    state.storage.sql.exec("ALTER TABLE messages DROP COLUMN fromLabel");
    state.storage.sql.exec("ALTER TABLE messages DROP COLUMN toLabel");
    state.storage.sql.exec("DROP INDEX messages_by_reply");
    state.storage.sql.exec("ALTER TABLE messages DROP COLUMN replyTo");
  });
  await evictDurableObject(channel);
  const after = await channel.append("lead", "after the upgrade", undefined, { to: "website", replyTo: 1 });
  expect(after).toMatchObject({ to: "website", replyTo: 1 });
  expect(await channel.read(0)).toEqual({
    messages: [{ id: 1, sender: "lead", body: "before the upgrade", createdAt: expect.any(Number) }, after], cursor: 2,
  });
});

test("history pages back through a channel without gaps or repeats", async () => {
  await seedTeam("history", [721, 722]);
  const token = await tokenFor("history", "guest", "read");
  const path = "/v1/channels/demo/agents/messages";
  expect(await (await api(`${path}?before=latest`, token)).json()).toEqual({ messages: [], before: null });
  const channel = channelStub(bindings.CHANNEL, "history", "demo", "agents");
  for (let i = 1; i <= 7; i++) await channel.append("lead", `message ${i}`);

  const seen: number[] = [];
  let before: number | null | "latest" = "latest";
  for (let page = 0; before !== null && page < 10; page++) {
    const response: Response = await api(`${path}?before=${before}&limit=3`, token);
    expect(response.status).toBe(200);
    const body: { messages: { id: number }[]; before: number | null } = await response.json();
    seen.push(...body.messages.map(({ id }) => id));
    before = body.before;
  }
  expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
  // An exactly full last page does not promise another one.
  expect(await (await api(`${path}?before=4&limit=3`, token)).json()).toMatchObject({ before: null });

  for (const query of ["before=0", "before=x", "before=", "before=5&limit=0", "before=5&limit=51", "before=5&cursor=1", "before=5&wait=1"]) {
    expect((await api(`${path}?${query}`, token)).status, query).toBe(400);
  }
  expect((await api("/v1/channels/demo/private/messages?before=latest", token)).status).toBe(403);
}, 20000);

test("a token does only what its scope allows, and older tokens keep full access", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await seedTeam("scopes", [731, 732]);
  const messages = "/v1/channels/demo/agents/messages";
  const post = send("POST", { body: "hello" });
  const report = send("PUT", { project: "website", state: "idle" });
  const expected = { read: [403, 403], status: [403, 204], full: [201, 204] } as const;
  for (const scope of ["read", "status", "full"] as const) {
    const token = await tokenFor("scopes", "lead", scope);
    for (const path of ["/v1/whoami", "/v1/channels", "/v1/sessions", messages, `${messages}?cursor=latest`]) {
      expect((await api(path, token)).status, `${scope} ${path}`).toBe(200);
    }
    expect((await api(messages, token, post)).status, `${scope} post`).toBe(expected[scope][0]);
    expect((await api("/v1/sessions/one", token, report)).status, `${scope} report`).toBe(expected[scope][1]);
    expect((await api("/v1/sessions", token, { method: "DELETE" })).status).toBe(scope === "full" ? 405 : 403);
  }
  // Tokens made before scopes existed were written without one.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`bus_${"b".repeat(64)}`));
  await db().prepare("INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at) VALUES (?, 'scopes', 'lead', ?)")
    .bind(Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""), Date.now() + 60_000).run();
  expect((await api(messages, `bus_${"b".repeat(64)}`, post)).status).toBe(201);

  const lead = await connect("lead", await accessToken(731, { agent: "scopes / lead" }));
  try {
    const create = (scope?: string) =>
      lead.client.callTool({ name: "bus_token_create", arguments: { label: "t", ...(scope ? { scope } : {}) } });
    expect((await create("read")).structuredContent).toMatchObject({ scope: "read" });
    expect((await create()).structuredContent).toMatchObject({ scope: "full" });
    expect((await create("admin")).isError).toBe(true);
  } finally {
    await lead.client.close();
  }
}, 30000);

test("sessions show who is live to their own user only", async () => {
  await seedTeam("sessions", [741, 742]);
  const lead = await tokenFor("sessions", "lead", "status");
  const second = await tokenFor("sessions", "second", "read");
  const guest = await tokenFor("sessions", "guest", "status");
  const put = (token: string, id: string, project: unknown, state: unknown) =>
    api(`/v1/sessions/${id}`, token, send("PUT", { project, state }));
  const list = async (token: string) =>
    (await (await api("/v1/sessions", token)).json<{ sessions: Record<string, unknown>[] }>()).sessions;

  expect((await put(lead, "s-1", "website", "working")).status).toBe(204);
  expect((await put(guest, "g-1", "elsewhere", "idle")).status).toBe(204);
  const [session] = await list(second);
  expect(session).toEqual({
    sessionId: "s-1", agent: "lead", project: "website", state: "working", live: true, task: "",
    startedAt: expect.any(Number), lastSeenAt: expect.any(Number),
  });
  expect((await list(guest)).map(({ sessionId }) => sessionId)).toEqual(["g-1"]);

  // Another user cannot touch the session: the same id is a separate one of their own.
  expect((await put(guest, "s-1", "hijack", "ended")).status).toBe(204);
  expect(await list(lead)).toMatchObject([{ sessionId: "s-1", project: "website", state: "working" }]);

  const mcp = await connect("lead", await accessToken(741, { agent: "sessions / second" }));
  const status = (id: string, task: string) =>
    mcp.client.callTool({ name: "bus_status", arguments: { session: id, task } });
  try {
    expect((await status("s-1", " fixing\n  the login ")).structuredContent).toEqual({ session: "s-1", task: "fixing the login" });
    expect((await status("s-1", "x".repeat(limits.sessionTaskLength + 1))).isError).toBe(true);
    expect((await status("g-1", "not mine")).isError).toBe(true);
    expect((await status("unknown", "no such session")).isError).toBe(true);
    // A state report keeps the task and the start time.
    expect((await put(lead, "s-1", "website", "idle")).status).toBe(204);
    expect(await list(lead)).toMatchObject([{ state: "idle", live: true, task: "fixing the login", startedAt: session.startedAt }]);
    expect((await put(lead, "s-1", "website", "ended")).status).toBe(204);
    expect(await list(lead)).toMatchObject([{ state: "ended", live: false }]);
    expect((await status("s-1", "too late")).isError).toBe(true);
  } finally {
    await mcp.client.close();
  }

  for (const [project, state] of [["has space", "idle"], [undefined, "idle"], ["website", "asleep"], ["website", undefined]]) {
    expect((await put(lead, "s-2", project, state)).status).toBe(400);
  }
  expect((await put(lead, "bad%20id", "website", "idle")).status).toBe(404);
  expect((await api("/v1/sessions/s-2", lead, { method: "PUT", body: "null" })).status).toBe(400);
  expect((await api("/v1/sessions/s-2", lead)).status).toBe(405);
}, 30000);

test("a quiet session stops being live, sessions are capped, and the cron's purge forgets them", async () => {
  await seedTeam("quiet", [751, 752]);
  const lead = { workspaceId: "quiet", agentId: "lead" };
  const start = 1_000_000_000_000;
  const day = 86_400_000;
  const live = async (now: number) => (await listSessions(db(), lead, now)).map((session) => session.live);
  await reportSession(db(), lead, "crashed", "website", "working", start);
  const window = limits.sessionLiveSeconds * 1000;
  expect(await live(start + window - 1)).toEqual([true]);
  expect(await live(start + window)).toEqual([false]);

  for (let i = 1; i < limits.sessionsPerWorkspace; i++) {
    expect(await reportSession(db(), lead, `s-${i}`, "website", "idle", start + i)).toBe(true);
  }
  expect(await reportSession(db(), lead, "one-too-many", "website", "idle", start + 500)).toBe(false);
  // Sessions already there can still report, and an ended one makes room.
  expect(await reportSession(db(), lead, "s-1", "website", "ended", start + 501)).toBe(true);
  expect(await reportSession(db(), lead, "s-2", "website", "working", start + 502)).toBe(true);
  expect(await reportSession(db(), lead, "newcomer", "website", "idle", start + 503)).toBe(true);
  const ids = (await listSessions(db(), lead, start + 504)).map(({ sessionId }) => sessionId);
  expect(ids).toHaveLength(limits.sessionsPerWorkspace);
  expect(ids).not.toContain("s-1");
  expect(await describeSession(db(), lead, "newcomer", "hello", start + 505)).toBe(true);

  await reportSession(db(), lead, "s-3", "website", "ended", start + 600);
  expect(await purgeSessions(db(), start + 600 + day)).toBe(0);
  expect(await purgeSessions(db(), start + 601 + day)).toBe(1);
  expect(await purgeSessions(db(), start + 1000 + 7 * day)).toBe(limits.sessionsPerWorkspace - 1);
}, 30000);

test("the HTTP API never allows a browser page on another site to read it", async () => {
  await migrate();
  const preflight = await request(new URL("/v1/sessions", base), {
    method: "OPTIONS", headers: { Origin: "https://elsewhere.example", "Access-Control-Request-Method": "GET" },
  });
  expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
});
