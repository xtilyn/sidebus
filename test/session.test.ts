import { expect, test } from "vitest";
import { loadSessionKeys, type SessionKeys, signSessionId, verifySessionId } from "../src/session";
import { accessToken, base, connect, requestWith, seed } from "./helpers";

const keyA = "a".repeat(64); // the key vitest.config.ts gives the worker
const keyB = "b".repeat(64);
const id = "c".repeat(64);
const listener = { workspaceId: "w", agentId: "listener" };

async function keys(current: string, previous?: string): Promise<SessionKeys> {
  const loaded = await loadSessionKeys({ SESSION_SIGNING_KEY: current, SESSION_SIGNING_KEY_PREVIOUS: previous });
  if ("error" in loaded) throw new Error(loaded.error);
  return loaded;
}

test("rejects a missing, short or non-hex key without echoing it", async () => {
  expect(await loadSessionKeys({})).toEqual({ error: "SESSION_SIGNING_KEY is not set" });
  expect(await loadSessionKeys({ SESSION_SIGNING_KEY: "  " })).toEqual({ error: "SESSION_SIGNING_KEY is not set" });
  for (const bad of ["ab".repeat(20), "z".repeat(64), "a".repeat(65)]) {
    const result = await loadSessionKeys({ SESSION_SIGNING_KEY: bad });
    expect(result).toEqual({ error: "SESSION_SIGNING_KEY must be at least 64 hex characters" });
  }
  expect(await loadSessionKeys({ SESSION_SIGNING_KEY: keyA, SESSION_SIGNING_KEY_PREVIOUS: "short" }))
    .toEqual({ error: "SESSION_SIGNING_KEY_PREVIOUS must be at least 64 hex characters" });
  expect((await keys(keyA, keyA.toUpperCase())).previous).toBeNull();
  expect((await keys(keyA, "")).previous).toBeNull();
});

test("a signed session ID only verifies for its own identity and key", async () => {
  const signed = await signSessionId(await keys(keyA), listener, id);
  expect(signed).toMatch(new RegExp(`^${id}\\.[a-f0-9]{64}$`));
  expect(await verifySessionId(await keys(keyA), listener, signed)).toBe(id);

  expect(await verifySessionId(await keys(keyA), { ...listener, agentId: "poster" }, signed)).toBeNull();
  expect(await verifySessionId(await keys(keyA), { ...listener, workspaceId: "other" }, signed)).toBeNull();
  expect(await verifySessionId(await keys(keyA), listener, `${"d".repeat(64)}${signed.slice(64)}`)).toBeNull();
  expect(await verifySessionId(await keys(keyA), listener, `${signed.slice(0, -1)}0`)).toBeNull();
  expect(await verifySessionId(await keys(keyA), listener, id)).toBeNull();

  // During a rollover the previous key is still accepted; afterwards it is not.
  expect(await verifySessionId(await keys(keyB, keyA), listener, signed)).toBe(id);
  expect(await verifySessionId(await keys(keyB), listener, signed)).toBeNull();
});

test("session IDs are no longer signed with the GitHub OAuth secret", async () => {
  const oldKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode("test-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const message = new TextEncoder().encode(JSON.stringify(["agent-comms-server:mcp-session", "w", "listener", id]));
  const signature = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", oldKey, message)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  expect(await verifySessionId(await keys(keyA), listener, `${id}.${signature}`)).toBeNull();
});

test("MCP sessions survive a key rotation with a rollover, and a missing key returns 503", async () => {
  await seed("rotate", ["INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('rotate', 'listener', '31')"]);
  const token = await accessToken(31);
  const session = await connect("listener", token);
  try {
    const sessionId = session.transport.sessionId!;
    const whoami = (fetcher: typeof fetch) => fetcher(base, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Mcp-Session-Id": sessionId,
        "Mcp-Protocol-Version": "2025-11-25",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bus_whoami", arguments: {} } }),
    });

    const rolled = await whoami(requestWith({ SESSION_SIGNING_KEY: keyB, SESSION_SIGNING_KEY_PREVIOUS: keyA }));
    expect(rolled.status).toBe(200);
    expect(await rolled.text()).toContain('"agentId":"listener"');
    // Responses are re-signed with the new key.
    expect(rolled.headers.get("Mcp-Session-Id"))
      .toBe(await signSessionId(await keys(keyB), { workspaceId: "rotate", agentId: "listener" }, sessionId.slice(0, 64)));

    expect((await whoami(requestWith({ SESSION_SIGNING_KEY: keyB }))).status).toBe(404);
    // 503, not 401: the client's sign-in is fine, the server is misconfigured.
    expect((await whoami(requestWith({ SESSION_SIGNING_KEY: undefined }))).status).toBe(503);
    expect((await whoami(requestWith({ SESSION_SIGNING_KEY: "short" }))).status).toBe(503);
  } finally {
    await session.client.close();
  }
}, 15000);
