import { expect, test } from "vitest";
import { accessToken, base, bindings, connect, request, seed } from "./helpers";

const api = (path: string, token?: string, init: RequestInit = {}) => request(new URL(path, base), {
  ...init,
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
});

async function agentToken(githubId: number, label: string) {
  const session = await connect(label, await accessToken(githubId));
  try {
    const created = await session.client.callTool({ name: "bus_token_create", arguments: { label, ttlDays: 1 } });
    return { ...(created.structuredContent as { token: string; tokenId: string }), session };
  } catch (error) {
    await session.client.close();
    throw error;
  }
}

test("agent tokens drive the HTTP API: long-poll wait, post, access control and revocation", async () => {
  await seed("api", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('api', 'coordinator', '11'), ('api', 'worker', '12')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('api', 'demo', 'jobs', 'coordinator'), ('api', 'demo', 'private', 'coordinator')",
    "INSERT INTO channel_memberships VALUES ('api', 'demo', 'jobs', 'coordinator', 1), ('api', 'demo', 'jobs', 'worker', 1), ('api', 'demo', 'private', 'coordinator', 1)",
  ]);
  const coordinator = await agentToken(11, "coordinator");
  const worker = await agentToken(12, "worker");
  const jobs = "/v1/channels/demo/jobs/messages";
  try {
    expect(coordinator.token).toMatch(/^bus_[a-f0-9]{64}$/);
    expect((await api("/v1/whoami")).status).toBe(401);
    expect((await api("/v1/whoami", "bus_" + "0".repeat(64))).status).toBe(401);
    expect(await (await api("/v1/whoami", coordinator.token)).json()).toEqual({ workspaceId: "api", agentId: "coordinator" });

    expect(await (await api(`${jobs}?cursor=latest`, coordinator.token)).json()).toEqual({ messages: [], cursor: 0 });
    expect((await api(`${jobs}?cursor=0&wait=26`, coordinator.token)).status).toBe(400);

    // The coordinator long-polls; the worker's post wakes it.
    const waiting = api(`${jobs}?cursor=0&wait=5`, coordinator.token);
    const posted = await api(jobs, worker.token, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: " build finished " }),
    });
    expect(posted.status).toBe(201);
    const message = await posted.json<{ id: number; sender: string; body: string }>();
    expect(message).toMatchObject({ id: 1, sender: "worker", body: "build finished" });
    expect(await (await waiting).json()).toEqual({ messages: [message], cursor: 1 });
    expect(await (await api(`${jobs}?cursor=latest`, coordinator.token)).json()).toEqual({ messages: [], cursor: 1 });

    // A wait for replies to message 1 is ended by its reply, not by another message.
    const send = (value: object) => api(jobs, worker.token, { method: "POST", body: JSON.stringify(value) });
    const forReply = api(`${jobs}?replyTo=1&wait=5`, coordinator.token);
    const other = await (await send({ body: "unrelated" })).json<{ id: number }>();
    const answered = await send({ body: "rebuilt", replyTo: 1 });
    expect(answered.status).toBe(201);
    const answer = await answered.json<{ id: number }>();
    expect(answer).toMatchObject({ id: 3, replyTo: 1 });
    expect(await (await forReply).json()).toEqual({ messages: [answer], cursor: 3 });
    expect(await (await api(`${jobs}?replyTo=1`, coordinator.token)).json()).toEqual({ messages: [answer], cursor: 3 });
    for (const replyTo of [0, -1, 1.5, "1", null, 99]) {
      expect((await send({ body: "x", replyTo })).status, String(replyTo)).toBe(400);
    }
    for (const query of ["replyTo=0", "replyTo=x", "replyTo=", "replyTo=1&before=latest", "replyTo=1&cursor=latest"]) {
      expect((await api(`${jobs}?${query}`, coordinator.token)).status, query).toBe(400);
    }

    expect((await api(jobs, worker.token, { method: "POST", body: JSON.stringify({ body: "  " }) })).status).toBe(400);
    expect((await api("/v1/channels/demo/private/messages", worker.token)).status).toBe(403);
    expect((await api("/v1/channels/demo/missing/messages", worker.token)).status).toBe(403);
    expect((await api("/v1/channels/demo/bad%2Fkey/messages", worker.token)).status).toBe(404);

    // MCP and HTTP share one log: the same message is visible through bus_read.
    const read = await coordinator.session.client.callTool({ name: "bus_read", arguments: { project: "demo", channel: "jobs" } });
    expect(read.structuredContent).toEqual({ messages: [message, other, answer], cursor: 3 });

    const listed = await worker.session.client.callTool({ name: "bus_token_list" });
    expect(listed.structuredContent).toMatchObject({ tokens: [{ tokenId: worker.tokenId, label: "worker" }] });
    const revoked = await worker.session.client.callTool({ name: "bus_token_revoke", arguments: { tokenId: worker.tokenId } });
    expect(revoked.isError).toBeFalsy();
    expect((await api("/v1/whoami", worker.token)).status).toBe(401);

    // Revoking the agent disables its tokens too.
    await bindings.CONTROL.prepare("UPDATE agents SET revoked_at = 1 WHERE workspace_id = 'api' AND id = 'coordinator'").run();
    expect((await api("/v1/whoami", coordinator.token)).status).toBe(401);
  } finally {
    await Promise.all([coordinator.session.client.close(), worker.session.client.close()]);
  }
}, 20000);

test("expired agent tokens are rejected", async () => {
  await seed("expiry", ["INSERT INTO agents (workspace_id, id) VALUES ('expiry', 'old')"]);
  const token = `bus_${"a".repeat(64)}`;
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  await bindings.CONTROL.prepare(
    "INSERT INTO agent_tokens (id, workspace_id, agent_id, expires_at) VALUES (?, 'expiry', 'old', ?)",
  ).bind(digest, Date.now() - 1000).run();
  expect((await api("/v1/whoami", token)).status).toBe(401);
  await bindings.CONTROL.prepare("UPDATE agent_tokens SET expires_at = ? WHERE id = ?").bind(Date.now() + 60_000, digest).run();
  expect((await api("/v1/whoami", token)).status).toBe(200);
});
