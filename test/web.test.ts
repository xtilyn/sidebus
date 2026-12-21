import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { limits } from "../src/limits";
import { createToken, listTokens, revokeToken } from "../src/tokens";
import { readCookie } from "../src/web";
import {
  accessToken, approve, authorize, base, bindings, migrate, pick, pickerChoices, request, requestWith, seed, withGitHub,
} from "./helpers";

// The chat page's browser session: sign-in, the cookie on /v1, sign-out, and what is refused.

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const db = () => bindings.CONTROL;
const messages = "/v1/channels/demo/agents/messages";
const send = (path: string, init: RequestInit = {}, via = request) => via(new URL(path, base), { redirect: "manual", ...init });
const fromPage = (cookie: string, init: RequestInit = {}): RequestInit =>
  ({ ...init, headers: { Cookie: cookie, Origin: base.origin, ...init.headers } });
const post = (cookie: string, headers: Record<string, string> = {}) =>
  send(messages, { method: "POST", body: JSON.stringify({ body: "hello", from: "me" }), headers: { Cookie: cookie, ...headers } });

/** Signs in on the page up to and including GitHub's redirect back. */
async function browserSignIn(githubId: number, via = request) {
  const login = await send("/login", { method: "POST", headers: { Origin: base.origin } }, via);
  expect(login.status).toBe(302);
  const github = new URL(login.headers.get("Location")!);
  expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(github.searchParams.get("redirect_uri")).toBe(`${base.origin}/callback`);
  expect(github.searchParams.get("code_challenge_method")).toBe("S256");
  const state = github.searchParams.get("state")!;
  const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
  const callback = await withGitHub(githubId, {}, () =>
    send(`/callback?state=${state}&code=upstream-code`, { headers: { Cookie: cookie } }, via));
  return { state, cookie, callback };
}

/** The session cookie a response sets, as a Cookie header. */
function sessionFrom(response: Response): string {
  const set = response.headers.getSetCookie().find((value) => value.startsWith("bus_web="));
  expect(set).toMatch(/^bus_web=bus_[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=604800$/);
  return set!.split(";")[0];
}

async function seedOne(workspace: string, githubId: number) {
  await seed(workspace, [
    `INSERT INTO agents (workspace_id, id, github_user_id) VALUES ('${workspace}', 'me', '${githubId}')`,
    `INSERT INTO channels (workspace_id, project_id, channel_key, owner_id) VALUES ('${workspace}', 'demo', 'agents', 'me')`,
    `INSERT INTO channel_memberships VALUES ('${workspace}', 'demo', 'agents', 'me', 1)`,
  ]);
}

test("signing in on the page gives a cookie that can read and post, until signing out", async () => {
  await seedOne("web", 901);
  const { callback, cookie: flow, state } = await browserSignIn(901);
  expect(callback.status).toBe(302);
  expect(callback.headers.get("Location")).toBe("/");
  expect(await callback.text()).toBe("");
  const cookie = sessionFrom(callback);

  const identity = { workspaceId: "web", agentId: "me" };
  expect(await (await send("/v1/whoami", { headers: { Cookie: cookie } })).json()).toEqual(identity);
  expect(await listTokens(db(), identity)).toMatchObject([{ label: "web sign-in", scope: "full" }]);
  expect((await post(cookie, { Origin: base.origin })).status).toBe(201);
  expect(await (await send(`${messages}?before=latest`, { headers: { Cookie: cookie } })).json())
    .toMatchObject({ messages: [{ body: "hello", from: "me", sender: "me" }] });

  // The sign-in link works once.
  expect((await send(`/callback?state=${state}&code=again`, { headers: { Cookie: flow } })).status).toBe(400);

  const out = await send("/logout", fromPage(cookie, { method: "POST" }));
  expect(out.status).toBe(303);
  expect(out.headers.get("Location")).toBe("/");
  expect(out.headers.get("Set-Cookie")).toMatch(/^bus_web=; .*Max-Age=0/);
  expect((await send("/v1/whoami", { headers: { Cookie: cookie } })).status).toBe(401);
  expect(await listTokens(db(), identity)).toEqual([]);
});

test("a request that changes something must come from the page's own origin", async () => {
  await seedOne("origin", 902);
  const cookie = sessionFrom((await browserSignIn(902)).callback);
  const foreign: Record<string, string>[] = [
    {}, { Origin: "null" }, { Origin: "https://sibling.example" }, { Origin: `${base.origin}.evil.example` },
  ];
  for (const headers of foreign) {
    expect((await post(cookie, headers)).status, JSON.stringify(headers)).toBe(403);
    expect((await send("/login", { method: "POST", headers })).status).toBe(403);
    expect((await send("/logout", { method: "POST", headers: { Cookie: cookie, ...headers } })).status).toBe(403);
    expect((await send("/v1/sessions/one", {
      method: "PUT", body: JSON.stringify({ project: "demo", state: "idle" }), headers: { Cookie: cookie, ...headers },
    })).status).toBe(403);
  }
  expect((await send("/login")).status).toBe(405);
  expect((await send("/logout", { headers: { Cookie: cookie } })).status).toBe(405);
  expect((await send("/v1/whoami", { headers: { Cookie: cookie } })).status).toBe(200);
  // A token in the header needs no Origin, as before.
  const token = cookie.slice("bus_web=".length);
  expect((await send(messages, {
    method: "POST", body: JSON.stringify({ body: "script" }), headers: { Authorization: `Bearer ${token}` },
  })).status).toBe(201);
});

test("another site cannot use the cookie to spend the agent's rate limit", async () => {
  await seedOne("spend", 911);
  const cookie = sessionFrom((await browserSignIn(911)).callback);
  const take = vi.fn(async () => ({ success: true }));
  const via = requestWith({ RL_AGENT: { limit: take } });
  const status = async (site: string, init: RequestInit = {}) =>
    (await send("/v1/whoami", { ...init, headers: { Cookie: cookie, "Sec-Fetch-Site": site } }, via)).status;
  for (const site of ["same-site", "cross-site"]) {
    expect(await status(site), site).toBe(403);
    expect(await status(site, { method: "POST" }), site).toBe(403);
  }
  expect(take).not.toHaveBeenCalled();
  for (const site of ["same-origin", "none"]) expect(await status(site), site).toBe(200);
  expect(take).toHaveBeenCalledTimes(2);
  // A token in the header works from anywhere, as before.
  expect((await send("/v1/whoami", {
    headers: { Authorization: `Bearer ${cookie.slice("bus_web=".length)}`, "Sec-Fetch-Site": "cross-site" },
  })).status).toBe(200);
});

test("the cookie never stands in for a bad Authorization header", async () => {
  await seedOne("header", 903);
  const cookie = sessionFrom((await browserSignIn(903)).callback);
  for (const Authorization of [`Bearer bus_${"0".repeat(64)}`, "Bearer ", "Basic abc", ""]) {
    expect((await send("/v1/whoami", { headers: { Cookie: cookie, Authorization } })).status, Authorization).toBe(401);
  }
  // The cookie is for /v1 only.
  expect((await send("/mcp", fromPage(cookie, { method: "POST", body: "{}" }))).status).toBe(401);
});

test("revoking the token or the agent, or suspending the workspace, ends the browser session at once", async () => {
  await seedOne("cut", 904);
  const identity = { workspaceId: "cut", agentId: "me" };
  const cookie = sessionFrom((await browserSignIn(904)).callback);
  const status = async (value = cookie) => (await send("/v1/whoami", { headers: { Cookie: value } })).status;
  expect(await status()).toBe(200);
  await db().prepare("UPDATE workspaces SET suspended_at = 1 WHERE id = 'cut'").run();
  expect(await status()).toBe(401);
  await db().prepare("UPDATE workspaces SET suspended_at = NULL WHERE id = 'cut'").run();
  expect(await status()).toBe(200);
  const [{ tokenId }] = await listTokens(db(), identity);
  expect(await revokeToken(db(), identity, tokenId)).toBe(true);
  expect(await status()).toBe(401);

  const second = sessionFrom((await browserSignIn(904)).callback);
  expect(await status(second)).toBe(200);
  await db().prepare("UPDATE agents SET revoked_at = 1 WHERE workspace_id = 'cut'").run();
  expect(await status(second)).toBe(401);
});

test("someone with several agents picks one, and an unapproved account is refused", async () => {
  await seedOne("several", 905);
  await db().prepare("INSERT INTO agents (workspace_id, id, owner_user_id) VALUES ('several', 'other', '905')").run();
  const signIn = await browserSignIn(905);
  expect(signIn.callback.status).toBe(200);
  expect(signIn.callback.headers.getSetCookie().some((value) => value.startsWith("bus_web="))).toBe(false);
  const html = await signIn.callback.text();
  expect(html).toContain("The chat page will act as the agent you choose");
  const choice = pickerChoices(html).indexOf("several / other");
  expect(choice).toBeGreaterThanOrEqual(0);
  expect((await pick(signIn, String(choice), { headers: { Origin: "https://sibling.example" } })).status).toBe(403);
  const picked = await pick(signIn, String(choice));
  expect(picked.headers.get("Location")).toBe("/");
  expect(await (await send("/v1/whoami", { headers: { Cookie: sessionFrom(picked) } })).json())
    .toEqual({ workspaceId: "several", agentId: "other" });

  const stranger = await browserSignIn(906);
  expect(stranger.callback.status).toBe(403);
  expect(stranger.callback.headers.getSetCookie()).toEqual([]);
});

test("a first sign-in on the page creates the same workspace as one from an agent", async () => {
  await approve(907);
  const cookie = sessionFrom((await browserSignIn(907)).callback);
  expect(await (await send("/v1/whoami", { headers: { Cookie: cookie } })).json())
    .toEqual({ workspaceId: expect.stringMatching(/^ws_/), agentId: "user907" });
});

test("an agent at its token limit is told so instead of being signed in", async () => {
  await seedOne("full", 908);
  for (let i = 0; i < limits.tokensPerAgent; i++) await createToken(db(), { workspaceId: "full", agentId: "me" }, "", 1);
  const { callback } = await browserSignIn(908);
  expect(callback.status).toBe(409);
  expect(await callback.text()).toMatch(/revoke one/);
  expect(callback.headers.getSetCookie()).toEqual([]);
});

test("an agent's sign-in page opens only from outside this origin, and a page sign-in cannot be approved for a client", async () => {
  await seedOne("outside", 909);
  expect(await accessToken(909)).toBeTruthy();
  const page = "/authorize?client_id=x";
  const refused = await send(page, { headers: { "Sec-Fetch-Site": "same-origin" } });
  expect(refused.status).toBe(403);
  // Other values reach the usual checks, here that the request is valid.
  for (const site of ["none", "cross-site", "same-site"]) {
    expect((await send(page, { headers: { "Sec-Fetch-Site": site } })).status, site).toBe(400);
  }
  const login = await send("/login", { method: "POST", headers: { Origin: base.origin } });
  const state = new URL(login.headers.get("Location")!).searchParams.get("state");
  const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
  expect((await send(`/authorize?state=${state}`, fromPage(cookie, { method: "POST" }))).status).toBe(403);
  // Another browser cannot finish it.
  expect((await send(`/callback?state=${state}&code=x`)).status).toBe(400);
});

// Browsers protect a __Host- cookie from sibling hosts, but not one whose name starts with another space.
const otherSpaces = ["\u2000", "\u00a0", "\u3000", "\ufeff", "\u2028", "\v", "\f"];

test("a cookie a sibling host could plant is not read as a protected one", async () => {
  for (const space of otherSpaces) {
    // Headers refuse some of these, so this is the string the Worker could be given.
    const asked = { headers: { get: () => `${space}__Host-bus_web=planted; \t__Host-bus_web=real ` } } as unknown as Request;
    expect(readCookie(asked, "__Host-bus_web"), JSON.stringify(space)).toBe("real");
  }
  await seedOne("plant", 912);
  // The sign-in step uses the same reader, so a planted one cannot finish someone else's sign-in.
  const login = await send("/login", { method: "POST", headers: { Origin: base.origin } });
  const state = new URL(login.headers.get("Location")!).searchParams.get("state");
  const cookie = login.headers.get("Set-Cookie")!.split(";")[0];
  const finish = (value: string) => withGitHub(912, {}, () => send(`/callback?state=${state}&code=x`, { headers: { Cookie: value } }));
  expect((await finish(`\u00a0${cookie}`)).status).toBe(400);
  expect((await finish(cookie)).status).toBe(302);
});

test("over plain http the cookie works on localhost only", async () => {
  await seedOne("plain", 913);
  const cookie = sessionFrom((await browserSignIn(913)).callback);
  const whoami = (origin: string) => request(new URL("/v1/whoami", origin), { headers: { Cookie: cookie } });
  expect((await whoami(base.origin)).status).toBe(200);
  expect((await whoami("http://bus.example.com")).status).toBe(401);
});

test("signing out of a suspended workspace still ends the session for good", async () => {
  await seedOne("paused", 914);
  const cookie = sessionFrom((await browserSignIn(914)).callback);
  await db().prepare("UPDATE workspaces SET suspended_at = 1 WHERE id = 'paused'").run();
  expect((await send("/logout", fromPage(cookie, { method: "POST" }))).status).toBe(303);
  await db().prepare("UPDATE workspaces SET suspended_at = NULL WHERE id = 'paused'").run();
  expect((await send("/v1/whoami", { headers: { Cookie: cookie } })).status).toBe(401);
});

test("over https the cookie is Secure and tied to the host", async () => {
  await migrate();
  const secure = new URL("https://bus.example.com/mcp");
  const via = requestWith({ MCP_RESOURCE: secure.href });
  const out = await via(new URL("/logout", secure), {
    method: "POST", redirect: "manual", headers: { Origin: secure.origin },
  });
  expect(out.headers.get("Set-Cookie")).toBe("__Host-bus_web=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure");
});

test("without static assets the page, its sign-in and the cookie are all off", async () => {
  await seedOne("off", 910);
  const cookie = sessionFrom((await browserSignIn(910)).callback);
  const off = requestWith({ ASSETS: undefined });
  for (const path of ["/login", "/logout"]) {
    expect((await send(path, fromPage(cookie, { method: "POST" }), off)).status).toBe(404);
  }
  expect((await send("/v1/whoami", { headers: { Cookie: cookie } }, off)).status).toBe(401);
  const agent = await authorize(910, { send: off });
  expect(agent.callback.status).toBe(302);
});
