import {
  createExecutionContext, createScheduledController, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub, clampRetention } from "../src/channel";
import worker from "../src/index";
import { ipKey, limits, retryAfterSeconds } from "../src/limits";
import { createToken } from "../src/tokens";
import { accessToken, base, bindings, connect, request, requestWith, seed } from "./helpers";

// The Rate Limiting bindings keep state for the whole run, so every test uses its own agents and IPs.

afterEach(() => vi.restoreAllMocks());

const json = { "Content-Type": "application/json" };
const exhausted = { limit: async () => ({ success: false }) } as RateLimit;

async function agentWithToken(workspace: string, githubId?: number) {
  await seed(workspace, [
    `INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('${workspace}', 'agent', ${githubId ?? "NULL"})`,
    `INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('${workspace}', 'demo', 'room', 'agent')`,
    `INSERT INTO channel_memberships VALUES ('${workspace}', 'demo', 'room', 'agent', 1)`,
  ]);
  const created = await createToken(bindings.CONTROL, { workspaceId: workspace, agentId: "agent" }, "", 1);
  if ("exceeded" in created) throw new Error("expected a token");
  return created.token;
}

test("the HTTP API caps message bytes and request bodies, and rate limits posts with 429 and Retry-After", async () => {
  const token = await agentWithToken("http-limits");
  const room = new URL("/v1/channels/demo/room/messages", base);
  const post = (body: string, init: RequestInit = {}) => request(room, {
    method: "POST", body, ...init, headers: { Authorization: `Bearer ${token}`, ...json, ...init.headers },
  });

  // Characters are not bytes: 5,000 two-byte characters are over the 8 KiB limit.
  expect((await post(JSON.stringify({ body: "é".repeat(5000) }))).status).toBe(413);
  expect((await post(JSON.stringify({ body: "é".repeat(4096) }))).status).toBe(201);
  expect((await post(JSON.stringify({ body: "x".repeat(limits.requestBytes) }))).status).toBe(413);

  // Every attempt above counted against RL_POST (60 a minute), so 57 more reach the limit.
  for (let i = 3; i < 60; i++) expect((await post(JSON.stringify({ body: `post ${i}` }))).status).toBe(201);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const limited = await post(JSON.stringify({ body: "one too many" }));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe(String(retryAfterSeconds));
  expect(await limited.json()).toEqual({ error: "rate_limited", retryAfterSeconds });
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({
    event: "rate_limited", outcome: "limited", reason: "RL_POST", workspaceId: "http-limits", agentId: "agent",
  }));

  // Reads still work, and ?wait= stops at 25 seconds.
  const read = (query: string, fetcher = request) =>
    fetcher(new URL(`${room.pathname}?${query}`, base), { headers: { Authorization: `Bearer ${token}` } });
  expect((await read("cursor=latest")).status).toBe(200);
  expect((await read("cursor=0&wait=26")).status).toBe(400);
  const { cursor: latest } = await (await read("cursor=latest")).json<{ cursor: number }>();
  expect((await read(`cursor=${latest}&wait=1`, requestWith({ RL_WAIT: exhausted }))).status).toBe(429);
  // A wait that can answer at once is not charged: messages after cursor 0 already exist.
  expect((await read("cursor=0&wait=1", requestWith({ RL_WAIT: exhausted }))).status).toBe(200);
  for (let i = 0; i < 31; i++) expect((await read("cursor=0&wait=5")).status).toBe(200);
  expect((await read("cursor=0", requestWith({ RL_AGENT: exhausted }))).status).toBe(429);
  // A deployment without the bindings skips the limits.
  const unlimited = await requestWith({ RL_POST: undefined, RL_AGENT: undefined })(room, {
    method: "POST", body: JSON.stringify({ body: "unlimited" }), headers: { Authorization: `Bearer ${token}`, ...json },
  });
  expect(unlimited.status).toBe(201);
}, 30000);

test("MCP tools return rateLimited and limit_exceeded results, and the transport returns 429", async () => {
  await seed("mcp-limits", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('mcp-limits', 'agent', '41')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('mcp-limits', 'demo', 'room', 'agent')",
    "INSERT INTO channel_memberships VALUES ('mcp-limits', 'demo', 'room', 'agent', 1)",
  ]);
  const bearer = await accessToken(41);
  const session = await connect("agent", bearer);
  const room = { project: "demo", channel: "room" };
  try {
    const tooBig = await session.client.callTool({ name: "bus_post", arguments: { ...room, body: "é".repeat(5000) } });
    expect(tooBig.isError).toBe(true);
    const tooLong = await session.client.callTool({ name: "bus_wait", arguments: { ...room, timeoutSeconds: 26 } });
    expect(tooLong.isError).toBe(true);

    for (let i = 0; i < 60; i++) {
      const posted = await session.client.callTool({ name: "bus_post", arguments: { ...room, body: `post ${i}` } });
      expect(posted.isError).toBeFalsy();
    }
    const limited = await session.client.callTool({ name: "bus_post", arguments: { ...room, body: "one too many" } });
    expect(limited.isError).toBe(true);
    expect(limited.structuredContent).toEqual({ error: "rate_limited", retryAfterSeconds });

    // bus_wait with messages already after the cursor returns them without charging RL_WAIT (30 a minute).
    for (let i = 0; i < 31; i++) {
      const ready = await session.client.callTool({ name: "bus_wait", arguments: { ...room, cursor: 0, timeoutSeconds: 5 } });
      expect(ready.isError).toBeFalsy();
    }

    for (let i = 0; i < limits.tokensPerAgent; i++) {
      expect((await session.client.callTool({ name: "bus_token_create", arguments: { ttlDays: 1 } })).isError).toBeFalsy();
    }
    const capped = await session.client.callTool({ name: "bus_token_create", arguments: { ttlDays: 1 } });
    expect(capped.isError).toBe(true);
    expect(capped.structuredContent).toEqual({ error: "limit_exceeded", limit: "tokensPerAgent", max: limits.tokensPerAgent });

    const transport = await requestWith({ RL_AGENT: exhausted })(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, ...json, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(transport.status).toBe(429);
    expect(transport.headers.get("Retry-After")).toBe(String(retryAfterSeconds));
    const huge = await request(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, ...json, Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(limits.requestBytes) } }),
    });
    expect(huge.status).toBe(413);
    // A batch would run every call for one RL_AGENT charge, so it is refused.
    const call = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bus_whoami", arguments: {} } });
    const batch = await request(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, ...json, Accept: "application/json, text/event-stream" },
      body: ` \n${JSON.stringify([call(1), call(2)])}`,
    });
    expect(batch.status).toBe(400);
    expect(await batch.json()).toMatchObject({ error: { code: -32600 } });
  } finally {
    await session.client.close();
  }
}, 30000);

test("parallel token creation never passes the per-agent cap", async () => {
  await seed("token-race", ["INSERT INTO agents (workspace_id, id) VALUES ('token-race', 'agent')"]);
  const identity = { workspaceId: "token-race", agentId: "agent" };
  const created = await Promise.all(
    Array.from({ length: limits.tokensPerAgent + 5 }, () => createToken(bindings.CONTROL, identity, "", 1)),
  );
  expect(created.filter((token) => "token" in token)).toHaveLength(limits.tokensPerAgent);
});

test("token creation is also capped per day, counting revoked tokens", async () => {
  await seed("token-churn", ["INSERT INTO agents (workspace_id, id) VALUES ('token-churn', 'agent')"]);
  const identity = { workspaceId: "token-churn", agentId: "agent" };
  const now = Date.now();
  await bindings.CONTROL.batch(Array.from({ length: limits.tokensPerAgentPerDay }, (_, i) => bindings.CONTROL.prepare(`
    INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at, revoked_at, created_at)
    VALUES (?, 'token-churn', 'agent', ?, ?, ?)
  `).bind(`revoked-${i}`, now + 86_400_000, now, now - 1000)));
  expect(await createToken(bindings.CONTROL, identity, "", 1)).toEqual({ exceeded: "tokensPerAgentPerDay" });
  await bindings.CONTROL.prepare("UPDATE agent_tokens SET created_at = ? WHERE workspace_id = 'token-churn'")
    .bind(now - 86_400_001).run();
  expect(await createToken(bindings.CONTROL, identity, "", 1)).toHaveProperty("token");
});

test("a full channel trims its oldest messages and their deliveries, and readers see missed", async () => {
  const stub = channelStub(bindings.CHANNEL, "trim", "demo", "busy");
  const ref = { workspaceId: "trim", projectId: "demo", channelKey: "busy" };
  await stub.subscribe(ref, "listener", "https://hooks.example/bus");
  // Fill the channel to the cap directly; appending 5,000 times would be slow.
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO messages (sender, body, createdAt) SELECT 'poster', 'm' || i, ? FROM n
    `, limits.messagesPerChannel, Date.now());
    state.storage.sql.exec("INSERT INTO deliveries (subscriptionId, messageId, nextAt) SELECT id, 1, ? FROM subscriptions",
      Date.now() + 3_600_000);
  });
  expect((await stub.read(0)).missed).toBeUndefined();

  const newest = await stub.append("poster", "over the cap", ref);
  expect(newest.id).toBe(limits.messagesPerChannel + 1);
  const page = await stub.read(0);
  expect(page.missed).toBe(true);
  expect(page.messages[0].id).toBe(2);
  expect(await stub.read(1)).not.toHaveProperty("missed");
  const { count, trimmedDeliveries } = await runInDurableObject(stub, (_, state) => ({
    count: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM messages").one().n,
    trimmedDeliveries: state.storage.sql.exec("SELECT 1 FROM deliveries WHERE messageId = 1").toArray().length,
  }));
  expect(count).toBe(limits.messagesPerChannel);
  expect(trimmedDeliveries).toBe(0);
  // append refuses an oversized body itself, whatever its caller checked.
  expect(await runInDurableObject(stub, (instance) => instance.append("poster", "x".repeat(limits.messageBytes + 1))
    .then(() => "stored", (error: Error) => error.name))).toBe("RangeError");
});

test("MAX_RETENTION_DAYS caps every channel, including one set to keep forever", async () => {
  expect(clampRetention(null, null)).toBeNull();
  expect(clampRetention(400, null)).toBe(400);
  expect(clampRetention(null, 365)).toBe(365);
  expect(clampRetention(400, 365)).toBe(365);
  expect(clampRetention(7, 365)).toBe(7);

  await seed("ceiling", [
    "INSERT INTO agents (workspace_id, id) VALUES ('ceiling', 'poster')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id, retention_days) VALUES ('ceiling', 'demo', 'log', 'poster', 0)",
  ]);
  const stub = channelStub(bindings.CHANNEL, "ceiling", "demo", "log");
  const old = await stub.append("poster", "old", { workspaceId: "ceiling", projectId: "demo", channelKey: "log" });
  await runInDurableObject(stub, (instance, state) => {
    state.storage.sql.exec("UPDATE messages SET createdAt = ? WHERE id = ?", Date.now() - 3 * 86_400_000, old.id);
    state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'nextPruneAt'", String(Date.now() - 1));
    const self = instance as unknown as { env: object };
    self.env = { ...self.env, MAX_RETENTION_DAYS: "2" };
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await stub.read(0)).toEqual({ messages: [], cursor: old.id, missed: true });
});

test("client registration is size-checked and the sign-in endpoints are rate limited per IP", async () => {
  const register = (metadata: object, fetcher = request, ip?: string) => fetcher(new URL("/register", base), {
    method: "POST",
    headers: { ...json, ...(ip ? { "cf-connecting-ip": ip } : {}) },
    body: JSON.stringify({ token_endpoint_auth_method: "none", ...metadata }),
  });
  const uris = (n: number) => Array.from({ length: n }, (_, i) => `http://localhost:4000/cb${i}`);
  expect((await register({ redirect_uris: uris(5) })).status).toBe(201);
  expect((await register({ redirect_uris: uris(6) })).status).toBe(400);
  expect((await register({ redirect_uris: uris(1), client_name: "n".repeat(101) })).status).toBe(400);
  expect((await register({ redirect_uris: uris(1), logo_uri: `https://x.example/${"p".repeat(9000)}` })).status).toBe(400);

  const ip = "203.0.113.41";
  const token = (fetcher = request) => fetcher(new URL("/token", base), {
    method: "POST", headers: { "cf-connecting-ip": ip }, body: new URLSearchParams({ grant_type: "bogus" }),
  });
  for (let i = 0; i < 30; i++) expect((await token()).status).not.toBe(429);
  const limited = await token();
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe(String(retryAfterSeconds));
  // Other paths only count against the general per-IP limit.
  expect((await request(new URL("/v1/whoami", base), { headers: { "cf-connecting-ip": ip } })).status).toBe(401);
  // Without the binding, the limit is skipped.
  expect((await token(requestWith({ RL_AUTH_IP: undefined }))).status).not.toBe(429);
  expect((await register({ redirect_uris: uris(1) }, requestWith({ RL_IP: exhausted }), "203.0.113.42")).status).toBe(429);
}, 20000);

test("per-IP limits key IPv6 clients by their /64", async () => {
  expect(ipKey("203.0.113.7")).toBe("203.0.113.7");
  expect(ipKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
  const key = "ip6:2001:db8:1:2::/64";
  expect(ipKey("2001:db8:1:2::1")).toBe(key);
  expect(ipKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe(key);
  expect(ipKey("2001:db8:1:3::1")).not.toBe(key);
  expect(ipKey("2001:db8::1")).toBe("ip6:2001:db8:0:0::/64");
  expect(ipKey("::1")).toBe("ip6:0:0:0:0::/64");

  // Two addresses in one /64 share the RL_AUTH_IP bucket.
  const token = (ip: string) => request(new URL("/token", base), {
    method: "POST", headers: { "cf-connecting-ip": ip }, body: new URLSearchParams({ grant_type: "bogus" }),
  });
  for (let i = 0; i < 30; i++) expect((await token(`2001:db8:41:1::${i + 1}`)).status).not.toBe(429);
  expect((await token("2001:db8:41:1:ffff::9")).status).toBe(429);
  expect((await token("2001:db8:41:2::1")).status).not.toBe(429);
}, 20000);

test("the hourly cron purges long-revoked and long-expired agent tokens", async () => {
  await seed("purge", ["INSERT INTO agents (workspace_id, id) VALUES ('purge', 'agent')"]);
  const day = 86_400_000;
  const now = Date.now();
  await bindings.CONTROL.prepare(`
    INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at, revoked_at) VALUES
      ('old-revoked', 'purge', 'agent', ?1, ?2), ('recent-revoked', 'purge', 'agent', ?1, ?3),
      ('old-expired', 'purge', 'agent', ?2, NULL), ('active', 'purge', 'agent', ?1, NULL)
  `).bind(now + day, now - 31 * day, now - day).run();

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: "17 * * * *" }), bindings, ctx);
  await waitOnExecutionContext(ctx);

  const { results } = await bindings.CONTROL.prepare(
    "SELECT id FROM agent_tokens WHERE workspace_id = 'purge' ORDER BY id",
  ).all<{ id: string }>();
  expect(results.map((row) => row.id)).toEqual(["active", "recent-revoked"]);
  // Both steps ran: the token purge and the OAuth provider's purge of expired KV records.
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "maintenance", reason: "token_purge", count: 2 }));
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "maintenance", reason: "oauth_purge", outcome: "ok" }));
});
