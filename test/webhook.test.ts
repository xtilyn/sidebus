import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { channelStub, signWebhook } from "../src/channel";
import { limits } from "../src/limits";
import { accessToken, bindings, connect, seed } from "./helpers";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const hookUrl = "https://hooks.example/bus";

async function deliveriesFor(subscriptionId: string) {
  const stub = channelStub(bindings.CHANNEL, "hooks", "demo", "events");
  return runInDurableObject(stub, (_, state) => state.storage.sql.exec<{ messageId: number; attempts: number }>(
    "SELECT messageId, attempts FROM deliveries WHERE subscriptionId = ?", subscriptionId,
  ).toArray());
}

test("webhooks deliver signed posts from other agents, retry failures and stop when access ends", async () => {
  await seed("hooks", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('hooks', 'listener', '21'), ('hooks', 'poster', '22')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('hooks', 'demo', 'events', 'listener')",
    "INSERT INTO channel_memberships VALUES ('hooks', 'demo', 'events', 'listener', 1), ('hooks', 'demo', 'events', 'poster', 1)",
  ]);
  const listener = await connect("listener", await accessToken(21));
  const poster = await connect("poster", await accessToken(22));
  const events = { project: "demo", channel: "events" };
  const stub = channelStub(bindings.CHANNEL, "hooks", "demo", "events");
  const runAlarm = () => runDurableObjectAlarm(stub);
  try {
    const insecure = await listener.client.callTool({
      name: "bus_subscribe", arguments: { ...events, url: "http://hooks.example/bus" },
    });
    expect(insecure.isError).toBe(true);

    const subscribed = await listener.client.callTool({ name: "bus_subscribe", arguments: { ...events, url: hookUrl } });
    const { subscriptionId, secret } = subscribed.structuredContent as { subscriptionId: string; secret: string };
    expect(subscriptionId).toMatch(/^sub_[a-f0-9]{24}$/);
    expect(secret).toMatch(/^whsec_[a-f0-9]{64}$/);
    expect((await listener.client.callTool({ name: "bus_subscriptions", arguments: events })).structuredContent)
      .toMatchObject({ subscriptions: [{ subscriptionId, url: hookUrl }] });

    // The first attempt fails, so the delivery stays queued with a retry time.
    const hook = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", hook);

    // The listener's own post is not sent to its own webhook.
    await listener.client.callTool({ name: "bus_post", arguments: { ...events, body: "my own note" } });
    expect(await deliveriesFor(subscriptionId)).toEqual([]);

    const post = await poster.client.callTool({ name: "bus_post", arguments: { ...events, body: "job 42 done", replyTo: 1 } });
    const message = post.structuredContent as { id: number };
    expect(message).toMatchObject({ replyTo: 1 });
    await vi.waitFor(async () => {
      await runAlarm();
      expect(hook).toHaveBeenCalledTimes(1);
    });
    expect(await deliveriesFor(subscriptionId)).toEqual([{ messageId: message.id, attempts: 1 }]);

    // Make the retry due now and let it succeed.
    hook.mockImplementation(async () => new Response("ok"));
    await runInDurableObject(stub, async (_, state) => {
      state.storage.sql.exec("UPDATE deliveries SET nextAt = 0");
      await state.storage.setAlarm(Date.now());
    });
    await vi.waitFor(async () => {
      await runAlarm();
      expect(hook).toHaveBeenCalledTimes(2);
    });
    expect(await deliveriesFor(subscriptionId)).toEqual([]);

    const [url, init] = hook.mock.calls[1];
    expect(url).toBe(hookUrl);
    const headers = new Headers(init.headers);
    const body = init.body as string;
    expect(JSON.parse(body)).toEqual({
      type: "message", subscriptionId, project: "demo", channel: "events", message, cursor: message.id,
    });
    expect(headers.get("X-Bus-Delivery")).toBe(`${subscriptionId}:${message.id}`);
    expect(headers.get("X-Bus-Signature")).toBe(await signWebhook(secret, headers.get("X-Bus-Timestamp")!, body));

    // Once the listener loses read access, its webhook is removed instead of delivered.
    await bindings.CONTROL.prepare(
      "DELETE FROM channel_memberships WHERE workspace_id = 'hooks' AND agent_id = 'listener'",
    ).run();
    await poster.client.callTool({ name: "bus_post", arguments: { ...events, body: "secret plans" } });
    await vi.waitFor(async () => {
      await runAlarm();
      expect(await deliveriesFor(subscriptionId)).toEqual([]);
    });
    expect(hook).toHaveBeenCalledTimes(2);
    expect(await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec("SELECT id FROM subscriptions").toArray())).toEqual([]);
    expect((await listener.client.callTool({
      name: "bus_unsubscribe", arguments: { ...events, subscriptionId },
    })).isError).toBe(true);
  } finally {
    await Promise.all([listener.client.close(), poster.client.close()]);
  }
}, 20000);

test("an agent can remove its own webhook", async () => {
  const stub = channelStub(bindings.CHANNEL, "solo", "demo", "events");
  const ref = { workspaceId: "solo", projectId: "demo", channelKey: "events" };
  const created = await stub.subscribe(ref, "me", hookUrl);
  if ("exceeded" in created) throw new Error("expected a subscription");
  expect(await stub.unsubscribe("someone-else", created.subscriptionId)).toBe(false);
  expect(await stub.unsubscribe("me", created.subscriptionId)).toBe(true);
  expect(await stub.subscriptions("me")).toEqual([]);
  for (let i = 0; i < 5; i++) expect(await stub.subscribe(ref, "me", `${hookUrl}/${i}`)).toHaveProperty("subscriptionId");
  expect(await stub.subscribe(ref, "me", hookUrl)).toEqual({ exceeded: "webhooksPerAgentPerChannel" });
});

test("a channel holds at most webhooksPerChannel webhooks across all agents", async () => {
  const stub = channelStub(bindings.CHANNEL, "crowded", "demo", "events");
  const ref = { workspaceId: "crowded", projectId: "demo", channelKey: "events" };
  for (let i = 0; i < limits.webhooksPerChannel; i++) {
    expect(await stub.subscribe(ref, `agent-${i}`, hookUrl)).toHaveProperty("subscriptionId");
  }
  expect(await stub.subscribe(ref, "late", hookUrl)).toEqual({ exceeded: "webhooksPerChannel" });
});

test("a refusing receiver is not retried, and deliveries over the workspace rate wait instead of sending", async () => {
  await seed("refused", ["INSERT INTO agents (workspace_id, id) VALUES ('refused', 'listener'), ('refused', 'poster')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('refused', 'demo', 'events', 'listener')",
    "INSERT INTO channel_memberships VALUES ('refused', 'demo', 'events', 'listener', 0)"]);
  const stub = channelStub(bindings.CHANNEL, "refused", "demo", "events");
  const ref = { workspaceId: "refused", projectId: "demo", channelKey: "events" };
  const created = await stub.subscribe(ref, "listener", hookUrl);
  if ("exceeded" in created) throw new Error("expected a subscription");
  const queued = () => runInDurableObject(stub, (_, state) => state.storage.sql.exec<{ attempts: number; nextAt: number }>(
    "SELECT attempts, nextAt FROM deliveries",
  ).toArray());
  const hook = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", hook);

  // Over the rate, nothing is sent and the delivery waits a minute without using an attempt.
  await runInDurableObject(stub, (instance) => {
    const self = instance as unknown as { env: object };
    self.env = { ...self.env, RL_AGENT: { limit: async () => ({ success: false }) } };
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await stub.append("poster", "hello", ref);
  await vi.waitFor(async () => {
    await runDurableObjectAlarm(stub);
    const [waiting] = await queued();
    expect(waiting.attempts).toBe(0);
    expect(waiting.nextAt).toBeGreaterThan(Date.now() + 50_000);
  });
  expect(hook).not.toHaveBeenCalled();

  // Once allowed, a 404 drops the delivery at once instead of retrying it.
  await runInDurableObject(stub, async (instance, state) => {
    const self = instance as unknown as { env: object };
    self.env = { ...self.env, RL_AGENT: undefined };
    state.storage.sql.exec("UPDATE deliveries SET nextAt = 0");
    await state.storage.setAlarm(Date.now());
  });
  await vi.waitFor(async () => {
    await runDurableObjectAlarm(stub);
    expect(await queued()).toEqual([]);
  });
  expect(hook).toHaveBeenCalledTimes(1);
});
