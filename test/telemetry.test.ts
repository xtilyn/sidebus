import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub } from "../src/channel";
import { record, recordError } from "../src/telemetry";
import { accessToken, base, bindings, connect, request, seed } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Captures every console line as text, plus the structured events among them. */
function captureLogs() {
  const lines: string[] = [];
  const events: Record<string, unknown>[] = [];
  const capture = (...args: unknown[]) => {
    for (const arg of args) {
      lines.push(typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg));
      if (typeof arg === "object" && arg !== null && "event" in arg) events.push(arg as Record<string, unknown>);
    }
  };
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(capture);
  }
  return { lines, events };
}

test("record copies only allowlisted fields and recordError keeps only the error name", () => {
  const { lines, events } = captureLogs();
  record(undefined, {
    event: "tool_call", surface: "mcp", outcome: "ok", reason: "bus_post", ms: 3,
    body: "leaked body", token: "bus_leaked", url: "https://hooks.example/secret?k=1",
  } as Parameters<typeof record>[1]);
  recordError(undefined, { event: "unhandled_error", surface: "channel" },
    new TypeError("D1 failed near SELECT secret FROM tokens"));

  expect(events).toEqual([
    { event: "tool_call", surface: "mcp", outcome: "ok", reason: "bus_post", ms: 3 },
    { event: "unhandled_error", surface: "channel", outcome: "error", error: "TypeError" },
  ]);
  expect(lines.join("\n")).not.toMatch(/leaked|hooks\.example|SELECT/);
});

test("record writes an Analytics Engine data point indexed by workspace, and skips it when USAGE is missing", () => {
  captureLogs();
  const usage = { writeDataPoint: vi.fn() };
  record({ USAGE: usage }, {
    event: "webhook_delivery", surface: "webhook", outcome: "retry", workspaceId: "w1", agentId: "a1",
    project: "secret-project", channel: "secret-channel", status: 500, ms: 12, attempts: 2,
  });
  expect(usage.writeDataPoint).toHaveBeenCalledWith({
    indexes: ["w1"],
    blobs: ["webhook_delivery", "webhook", "retry", "", "a1"],
    doubles: [1, 12, 500, 0],
  });
  // Project and channel names stay out of Analytics Engine.
  expect(JSON.stringify(usage.writeDataPoint.mock.calls)).not.toContain("secret-");

  record({ USAGE: usage }, { event: "auth_failure", surface: "http", outcome: "denied", reason: "token_missing" });
  expect(usage.writeDataPoint).toHaveBeenLastCalledWith(expect.objectContaining({ indexes: ["-"] }));

  // A failing or missing binding never breaks the caller.
  usage.writeDataPoint.mockImplementation(() => { throw new Error("too big"); });
  expect(() => record({ USAGE: usage }, { event: "signin", surface: "oauth", outcome: "ok" })).not.toThrow();
  expect(() => record({}, { event: "signin", surface: "oauth", outcome: "ok" })).not.toThrow();
});

test("no message body, token, webhook URL or secret reaches a log line", async () => {
  await seed("telemetry", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('telemetry', 'listener', '41'), ('telemetry', 'poster', '42')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('telemetry', 'demo', 'logs', 'listener')",
    "INSERT INTO channel_memberships VALUES ('telemetry', 'demo', 'logs', 'listener', 1), ('telemetry', 'demo', 'logs', 'poster', 1)",
  ]);
  const { lines, events } = captureLogs();
  const sentinel = crypto.randomUUID().replaceAll("-", "");
  const mcpBody = `mcp-body-${sentinel}`;
  const httpBody = `http-body-${sentinel}`;
  const hookUrl = `https://hooks.example/path-${sentinel}?k=query-${sentinel}`;
  const wrongToken = `bus_wrong${sentinel}`;
  const events_ = { project: "demo", channel: "logs" };

  const listenerToken = await accessToken(41);
  const posterToken = await accessToken(42);
  const listener = await connect("listener", listenerToken);
  const poster = await connect("poster", posterToken);
  let agentToken = "";
  let webhookSecret = "";
  try {
    const subscribed = await listener.client.callTool({ name: "bus_subscribe", arguments: { ...events_, url: hookUrl } });
    webhookSecret = (subscribed.structuredContent as { secret: string }).secret;
    const created = await listener.client.callTool({ name: "bus_token_create", arguments: { label: `label-${sentinel}` } });
    agentToken = (created.structuredContent as { token: string }).token;
    expect(agentToken).toMatch(/^bus_/);

    // The webhook's delivery fails, so the alarm logs a retry.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
    await poster.client.callTool({ name: "bus_post", arguments: { ...events_, body: mcpBody, from: `from-${sentinel}`, to: `to-${sentinel}` } });
    await listener.client.callTool({ name: "bus_wait", arguments: { ...events_, cursor: 1, timeoutSeconds: 1 } });
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(channelStub(bindings.CHANNEL, "telemetry", "demo", "logs"));
      expect(events).toContainEqual(expect.objectContaining({ event: "webhook_delivery", outcome: "retry" }));
    });
    vi.unstubAllGlobals();

    const api = new URL("/v1/channels/demo/logs/messages", base);
    const posted = await request(api, {
      method: "POST",
      headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: httpBody, from: `from-${sentinel}`, to: `to-${sentinel}` }),
    });
    expect(posted.status).toBe(201);
    expect((await request(api, { headers: { Authorization: `Bearer ${wrongToken}` } })).status).toBe(401);
    expect((await request(`${api.href}?cursor=0&wait=1`, { headers: { Authorization: `Bearer ${agentToken}` } })).status)
      .toBe(200);

    // Neither the project nor the task a session reports is logged.
    const reported = await request(new URL("/v1/sessions/s-1", base), {
      method: "PUT", headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ project: `project-${sentinel}`, state: "working" }),
    });
    expect(reported.status).toBe(204);
    const described = await listener.client.callTool({
      name: "bus_status", arguments: { session: "s-1", task: `task ${sentinel}` },
    });
    expect(described.isError).toBeFalsy();

    // A forged session ID is refused without logging it.
    const forgedSession = `${listener.transport.sessionId!.slice(0, -1)}0`;
    const hijack = await request(base, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${posterToken}`, "Mcp-Session-Id": forgedSession, "Mcp-Protocol-Version": "2025-11-25" },
    });
    expect(hijack.status).toBe(404);
    expect((await request(base, { method: "POST", headers: { Authorization: `Bearer not-a-real-${sentinel}` } })).status)
      .toBe(401);

    const unsubscribed = await listener.client.callTool({
      name: "bus_subscriptions", arguments: events_,
    });
    const [{ subscriptionId }] = (unsubscribed.structuredContent as { subscriptions: { subscriptionId: string }[] })
      .subscriptions;
    await listener.client.callTool({ name: "bus_unsubscribe", arguments: { ...events_, subscriptionId } });
  } finally {
    await Promise.all([listener.client.close(), poster.client.close()]);
  }

  const output = lines.join("\n");
  for (const secret of [
    sentinel, mcpBody, httpBody, hookUrl, "/path-", "query-", agentToken, webhookSecret, wrongToken,
    listenerToken, posterToken, "test-upstream-token", "upstream-code", "test-secret",
  ]) {
    expect(secret).not.toBe("");
    expect(output).not.toContain(secret);
  }
  expect(output).not.toContain(listener.transport.sessionId!.slice(0, 64));

  const seen = (event: string, fields: Record<string, unknown> = {}) =>
    expect(events).toContainEqual(expect.objectContaining({ event, ...fields }));
  seen("signin", { outcome: "ok", workspaceId: "telemetry", agentId: "listener" });
  seen("tool_call", { reason: "bus_post", outcome: "ok", workspaceId: "telemetry", agentId: "poster", project: "demo" });
  seen("message_posted", { surface: "mcp", agentId: "poster" });
  seen("message_posted", { surface: "http", agentId: "listener" });
  seen("wait_finished", { surface: "mcp", outcome: "timeout" });
  seen("wait_finished", { surface: "http", outcome: "message" });
  seen("token_created", { outcome: "ok", agentId: "listener" });
  seen("webhook_subscribed", { host: "hooks.example" });
  seen("webhook_unsubscribed", { host: "hooks.example" });
  seen("webhook_delivery", { outcome: "retry", status: 500, attempts: 1, host: "hooks.example" });
  seen("api_request", { reason: "post", status: 201, outcome: "ok" });
  seen("api_request", { reason: "wait", status: 200 });
  seen("api_request", { reason: "session_report", status: 204 });
  seen("tool_call", { reason: "bus_status", outcome: "ok" });
  seen("auth_failure", { surface: "http", reason: "token_invalid", outcome: "denied" });
  seen("auth_failure", { surface: "mcp", reason: "session_signature" });
  seen("auth_failure", { surface: "oauth", reason: "invalid_approval" });
  seen("auth_failure", { surface: "oauth", status: 401 });
}, 20000);
