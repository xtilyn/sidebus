#!/usr/bin/env node
// Check a live deployment from the outside. Nothing secret goes on the command line:
//
//   PUBLIC_URL=https://bus.example.com npm run smoke
//
// Always checked: the OAuth authorization-server metadata, the protected-resource metadata (its
// `resource` must be PUBLIC_URL/mcp), /mcp answering 401 with a WWW-Authenticate challenge, and
// /v1/whoami answering 401 without a token.
//
// With SIDEBUS_TOKEN (an agent token from bus_token_create), SMOKE_PROJECT and SMOKE_CHANNEL
// set, it also posts one message to that channel, reads it back and runs a short wait through the
// HTTP API. Use a channel kept for this: every run adds a message. The token is never printed.
//
// Exit codes: 0 all checks passed, 1 a check failed or the setup is wrong.

import { fileURLToPath } from "node:url";

const timeoutMs = 20_000;

export class SmokeError extends Error {}

function check(condition, message) {
  if (!condition) throw new SmokeError(message);
}

async function readJson(response, what) {
  try {
    return await response.json();
  } catch {
    throw new SmokeError(`${what} did not return JSON`);
  }
}

/** Run the checks against `base`. Returns the names of the checks that passed; throws SmokeError. */
export async function smoke({ base, token, project, channel, fetch = globalThis.fetch, log = () => {} }) {
  const origin = new URL(base).origin;
  const resource = `${origin}/mcp`;
  const passed = [];
  const get = (path, init = {}) =>
    fetch(new URL(path, origin), { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), ...init });
  const step = async (name, run) => {
    await run();
    passed.push(name);
    log(`ok   ${name}`);
  };

  await step("authorization server metadata", async () => {
    const response = await get("/.well-known/oauth-authorization-server");
    check(response.status === 200, `/.well-known/oauth-authorization-server answered ${response.status}`);
    const metadata = await readJson(response, "authorization server metadata");
    for (const field of ["issuer", "authorization_endpoint", "token_endpoint"]) {
      check(typeof metadata[field] === "string" && metadata[field].startsWith(origin),
        `authorization server metadata ${field} is not on ${origin}`);
    }
  });

  let resourceMetadataUrl;
  await step("/mcp rejects a request without a token", async () => {
    const response = await get("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    await response.body?.cancel();
    check(response.status === 401, `/mcp without a token answered ${response.status}, expected 401`);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    check(/^Bearer\b/i.test(challenge), "/mcp 401 has no Bearer WWW-Authenticate challenge");
    resourceMetadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    // The metadata must come from this deployment, not from wherever the challenge points.
    if (resourceMetadataUrl) {
      let advertised;
      try { advertised = new URL(resourceMetadataUrl, origin).origin; } catch { advertised = undefined; }
      check(advertised === origin, `resource_metadata is not on ${origin}`);
    }
  });

  await step("protected resource metadata", async () => {
    // Prefer the URL the challenge advertises, as MCP clients do.
    const response = await get(resourceMetadataUrl ?? "/.well-known/oauth-protected-resource/mcp");
    check(response.status === 200, `protected resource metadata answered ${response.status}`);
    const metadata = await readJson(response, "protected resource metadata");
    check(metadata.resource === resource, `protected resource metadata names ${metadata.resource}, expected ${resource}`);
    check(Array.isArray(metadata.authorization_servers) && metadata.authorization_servers.length > 0,
      "protected resource metadata lists no authorization server");
  });

  await step("/v1/whoami rejects a request without a token", async () => {
    const response = await get("/v1/whoami");
    await response.body?.cancel();
    check(response.status === 401, `/v1/whoami without a token answered ${response.status}, expected 401`);
  });

  if (!token) {
    log("skip message round trip (set SIDEBUS_TOKEN, SMOKE_PROJECT and SMOKE_CHANNEL to run it)");
    return passed;
  }
  check(project && channel, "SIDEBUS_TOKEN needs SMOKE_PROJECT and SMOKE_CHANNEL");

  const headers = { Authorization: `Bearer ${token}` };
  const messages = `/v1/channels/${encodeURIComponent(project)}/${encodeURIComponent(channel)}/messages`;
  let start;
  let posted;

  await step("/v1/whoami with the token", async () => {
    const response = await get("/v1/whoami", { headers });
    check(response.status === 200, `/v1/whoami with the token answered ${response.status}`);
    const who = await readJson(response, "/v1/whoami");
    check(typeof who.agentId === "string", "/v1/whoami returned no agentId");
  });

  await step("post a message", async () => {
    const latest = await get(`${messages}?cursor=latest`, { headers });
    check(latest.status === 200, `reading the latest cursor answered ${latest.status}`);
    start = (await readJson(latest, "latest cursor")).cursor;
    const response = await get(messages, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ body: `smoke test ${new Date().toISOString()}` }),
    });
    check(response.status === 201, `posting answered ${response.status}`);
    posted = await readJson(response, "post");
    check(Number.isInteger(posted.id) && posted.id > start, "the posted message has no new id");
  });

  await step("read the message back", async () => {
    const response = await get(`${messages}?cursor=${start}`, { headers });
    check(response.status === 200, `reading answered ${response.status}`);
    const page = await readJson(response, "read");
    check(page.messages?.some((message) => message.id === posted.id), "the posted message was not read back");
  });

  await step("short wait", async () => {
    // Nothing new after our own message, so this parks for about 2 seconds and returns an empty page,
    // unless someone else posts first. Either answer proves the wait path works.
    const response = await get(`${messages}?cursor=${posted.id}&wait=2`, { headers });
    check(response.status === 200, `waiting answered ${response.status}`);
    const page = await readJson(response, "wait");
    check(Array.isArray(page.messages) && Number.isInteger(page.cursor), "the wait returned no page");
  });

  return passed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const base = process.env.PUBLIC_URL;
  if (!base) {
    console.error("smoke: set PUBLIC_URL to the deployment's origin, for example https://bus.example.com");
    process.exit(1);
  }
  try {
    await smoke({
      base,
      token: process.env.SIDEBUS_TOKEN || undefined,
      project: process.env.SMOKE_PROJECT,
      channel: process.env.SMOKE_CHANNEL,
      log: (line) => console.log(`smoke: ${line}`),
    });
    console.log(`smoke: ${new URL(base).origin} passed`);
  } catch (error) {
    console.error(`smoke: FAILED: ${error instanceof SmokeError ? error.message : error}`);
    process.exit(1);
  }
}
