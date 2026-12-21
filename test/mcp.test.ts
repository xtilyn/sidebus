import { runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { accessToken, base, bindings, connect, request, seed } from "./helpers";

test("two OAuth-authenticated MCP sessions exchange a message after a blocking wait", async () => {
  await seed("work", [
    "INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('work', 'listener', '1'), ('work', 'poster', '2')",
    "INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('work', 'demo', 'exchange', 'listener'), ('work', 'demo', 'restricted', 'listener')",
    "INSERT INTO channel_memberships VALUES ('work', 'demo', 'exchange', 'listener', 1), ('work', 'demo', 'exchange', 'poster', 1), ('work', 'demo', 'restricted', 'listener', 1)",
  ]);

  expect((await request(base)).status).toBe(401);
  const listenerToken = await accessToken(1);
  const posterToken = await accessToken(2);
  const listener = await connect("listener", listenerToken);
  const poster = await connect("poster", posterToken);
  const exchange = { project: "demo", channel: "exchange" };
  try {
    expect((await listener.client.callTool({ name: "bus_whoami" })).structuredContent)
      .toEqual({ workspaceId: "work", agentId: "listener" });
    expect((await poster.client.callTool({
      name: "bus_read", arguments: { ...exchange, channel: "restricted" },
    })).isError).toBe(true);
    const hijack = await request(base, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${posterToken}`,
        "Mcp-Session-Id": listener.transport.sessionId!,
        "Mcp-Protocol-Version": "2025-11-25",
      },
    });
    expect(hijack.status).toBe(404);
    const wait = listener.client.callTool({ name: "bus_wait", arguments: { ...exchange, timeoutSeconds: 3 } });
    const channel = bindings.CHANNEL.getByName("work:demo:exchange");
    await vi.waitFor(async () => {
      expect(await runInDurableObject(channel, (_, state) => state.getWebSockets().length)).toBe(1);
    });
    const post = await poster.client.callTool({ name: "bus_post", arguments: { ...exchange, body: "wake up" } });
    expect(post.structuredContent).toMatchObject({ sender: "poster", body: "wake up" });
    expect((await wait).structuredContent).toEqual({ cursor: 1, messages: [post.structuredContent] });
    expect(post.structuredContent).not.toHaveProperty("replyTo");

    // Message 1 is a question: a wait for its replies is not ended by another message.
    const forReply = listener.client.callTool({
      name: "bus_wait", arguments: { ...exchange, replyTo: 1, timeoutSeconds: 5 },
    });
    await vi.waitFor(async () => {
      expect(await runInDurableObject(channel, (_, state) => state.getWebSockets().length)).toBe(1);
    });
    await poster.client.callTool({ name: "bus_post", arguments: { ...exchange, body: "something else" } });
    const reply = await poster.client.callTool({
      name: "bus_post", arguments: { ...exchange, body: "the answer", to: "website", replyTo: 1 },
    });
    expect(reply.structuredContent).toMatchObject({ id: 3, to: "website", replyTo: 1 });
    const replies = { cursor: 3, messages: [reply.structuredContent] };
    expect((await forReply).structuredContent).toEqual(replies);
    expect((await listener.client.callTool({ name: "bus_read", arguments: { ...exchange, replyTo: 1 } })).structuredContent)
      .toEqual(replies);
    for (const replyTo of [0, -1, 1.5, "1", 99]) {
      expect((await poster.client.callTool({ name: "bus_post", arguments: { ...exchange, body: "x", replyTo } })).isError,
        String(replyTo)).toBe(true);
    }
    expect((await listener.client.callTool({ name: "bus_read", arguments: { ...exchange, cursor: 3 } })).structuredContent)
      .toEqual({ cursor: 3, messages: [] });
  } finally {
    await Promise.all([listener.client.close(), poster.client.close()]);
  }
}, 15000);
