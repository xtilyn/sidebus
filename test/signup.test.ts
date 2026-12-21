import { afterEach, expect, test, vi } from "vitest";
import { agentIdFor, minAccountAgeDays, signupMode } from "../src/accounts";
import {
  accessToken, approve, authorize, bindings, connect, formTargets, migrate, pick, pickerChoices, requestWith,
} from "./helpers";
import { redirectSource } from "../src/identity";

afterEach(() => vi.restoreAllMocks());

const db = () => bindings.CONTROL;
const count = async (sql: string, ...values: unknown[]) =>
  (await db().prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...values).first<{ n: number }>())!.n;

async function whoami(token: string) {
  const session = await connect("signup", token);
  try {
    return (await session.client.callTool({ name: "bus_whoami" })).structuredContent as { workspaceId: string; agentId: string };
  } finally {
    await session.client.close();
  }
}

test("parses the sign-up settings", () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(signupMode(undefined)).toBe("invite");
  expect(signupMode(" open ")).toBe("open");
  expect(signupMode("waitlist")).toBe("waitlist");
  expect(signupMode("everyone")).toBe("invite");
  expect(minAccountAgeDays(undefined)).toBe(30);
  expect(minAccountAgeDays("0")).toBe(0);
  expect(minAccountAgeDays("-1")).toBe(30);
  expect(agentIdFor("octo-cat")).toBe("octo-cat");
  expect(agentIdFor("-odd.name")).toBe("odd-name");
  expect(agentIdFor("")).toBe("agent");
});

test("invite mode refuses unapproved accounts; an approved first sign-in creates a workspace, project and agent", async () => {
  await migrate();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const refused = await authorize(100, { login: "stranger" });
  expect(refused.callback.status).toBe(403);
  expect(await refused.callback.text()).toMatch(/invite-only/);
  expect(await count("users WHERE id = '100'")).toBe(0);
  expect(await count("signup_requests")).toBe(0);

  await approve(101);
  const identity = await whoami(await accessToken(101, { login: "octocat" }));
  expect(identity).toEqual({ workspaceId: expect.stringMatching(/^ws_[a-f0-9]{16}$/), agentId: "octocat" });
  expect(await db().prepare("SELECT name FROM workspaces WHERE id = ?").bind(identity.workspaceId).first())
    .toEqual({ name: "octocat" });
  expect(await count("projects WHERE workspace_id = ? AND id = 'default'", identity.workspaceId)).toBe(1);
  expect(await db().prepare("SELECT role FROM workspace_members WHERE user_id = '101'").all())
    .toMatchObject({ results: [{ role: "owner" }] });

  // A later sign-in reuses the workspace and refreshes the login.
  expect(await whoami(await accessToken(101, { login: "renamed" }))).toEqual(identity);
  expect(await count("workspace_members WHERE user_id = '101'")).toBe(1);
  expect(await db().prepare("SELECT github_login AS login FROM users WHERE id = '101'").first())
    .toEqual({ login: "renamed" });

  // A suspended user cannot sign in.
  await db().prepare("UPDATE users SET suspended_at = 1 WHERE id = '101'").run();
  const suspended = await authorize(101);
  expect(suspended.callback.status).toBe(403);
  expect(await suspended.callback.text()).toMatch(/suspended/);
}, 20000);

test("waitlist mode records a request, and approval lets the account in", async () => {
  await migrate();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = requestWith({ SIGNUP_MODE: "waitlist" });
  const waiting = await authorize(200, { login: "hopeful", send });
  expect(waiting.callback.status).toBe(403);
  expect(await waiting.callback.text()).toMatch(/waitlist/);
  expect(await db().prepare("SELECT github_login AS login, approved_at AS approvedAt FROM signup_requests WHERE user_id = '200'")
    .first()).toEqual({ login: "hopeful", approvedAt: null });
  expect(await count("users WHERE id = '200'")).toBe(0);

  await db().prepare("UPDATE signup_requests SET approved_at = 1 WHERE user_id = '200'").run();
  expect(await whoami(await accessToken(200, { login: "hopeful", send }))).toMatchObject({ agentId: "hopeful" });
}, 20000);

test("open mode refuses young GitHub accounts", async () => {
  await migrate();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const send = requestWith({ SIGNUP_MODE: "open" });
  const young = await authorize(300, { login: "fresh", createdAt: new Date().toISOString(), send });
  expect(young.callback.status).toBe(403);
  expect(await young.callback.text()).toMatch(/too new/);
  expect(await count("workspace_members WHERE user_id = '300'")).toBe(0);

  // The floor is configurable.
  const noFloor = requestWith({ SIGNUP_MODE: "open", MIN_GITHUB_ACCOUNT_AGE_DAYS: "0" });
  expect(await whoami(await accessToken(300, { login: "fresh", createdAt: new Date().toISOString(), send: noFloor })))
    .toMatchObject({ agentId: "fresh" });
  expect(await whoami(await accessToken(301, { login: "veteran", send }))).toMatchObject({ agentId: "veteran" });
}, 20000);

test("the sign-in pages' form-action names only the client's origin or scheme", () => {
  expect(redirectSource("http://localhost:44725/callback")).toBe("http://localhost:44725");
  expect(redirectSource("https://client.example/oauth/callback?a=b")).toBe("https://client.example");
  expect(redirectSource("cursor://anysphere.cursor-mcp/oauth")).toBe("cursor:");
  expect(redirectSource("http://[::1]:3000/callback")).toBe("http:");
  // A host may contain ";", which would start another directive.
  expect(redirectSource("https://a;script-src/callback")).toBe("https:");
});

test("a user with several agents picks one, and the picker checks the cookie, Origin and choice", async () => {
  await approve(400);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const first = await connect("owner", await accessToken(400, { login: "owner" }));
  try {
    const created = await first.client.callTool({ name: "bus_agent_create", arguments: { agent: "poster" } });
    expect(created.isError).toBeFalsy();
  } finally {
    await first.client.close();
  }
  const { workspaceId } = (await db().prepare("SELECT workspace_id AS workspaceId FROM workspace_members WHERE user_id = '400'")
    .first<{ workspaceId: string }>())!;

  const authorized = await authorize(400, { login: "owner" });
  expect(authorized.callback.status).toBe(200);
  expect(authorized.callback.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  expect(formTargets(authorized.callback)).toEqual(["'self'", "http://localhost:4000"]);
  // The picker renews the browser cookie, so it lasts as long as the pick entry.
  expect(authorized.callback.headers.get("Set-Cookie")).toMatch(new RegExp(`^${authorized.cookie}; .*Max-Age=300`));
  const choices = pickerChoices(await authorized.callback.text());
  expect(choices).toEqual([`${workspaceId} / owner`, `${workspaceId} / poster`]);

  expect((await pick(authorized, "1", { headers: { Origin: "https://wrong.example" } })).status).toBe(403);
  expect((await pick(authorized, "1", { headers: { Cookie: `bus_${authorized.state}=wrong` } })).status).toBe(400);
  expect((await pick(authorized, "7")).status).toBe(400);
  expect((await pick(authorized, "poster")).status).toBe(400);
  const picked = await pick(authorized, "1");
  expect(picked.status).toBe(302);
  // The pick is single use.
  expect((await pick(authorized, "1")).status).toBe(400);
  expect(await whoami(await authorized.finish(picked.headers.get("Location")!))).toEqual({ workspaceId, agentId: "poster" });

  // An agent revoked after the picker was shown cannot be chosen.
  const stale = await authorize(400, { login: "owner" });
  expect(stale.callback.status).toBe(200);
  await db().prepare("UPDATE agents SET revoked_at = 1 WHERE workspace_id = ? AND id = 'poster'").bind(workspaceId).run();
  expect((await pick(stale, "1")).status).toBe(403);

  // With one agent left, sign-in skips the picker.
  expect(await whoami(await accessToken(400, { login: "owner" }))).toEqual({ workspaceId, agentId: "owner" });
}, 30000);

test("scripts/seed-demo.sql gives one account both demo agents", async () => {
  await migrate();
  const { default: script } = await import("../scripts/seed-demo.sql?raw");
  const statements = script.replaceAll("GITHUB_ACCOUNT_ID", "900").split(/;\s*\n/)
    .map((sql) => sql.split("\n").filter((line) => !line.startsWith("--")).join("\n").trim())
    .filter(Boolean);
  await db().batch(statements.map((sql) => db().prepare(sql)));
  const listener = await accessToken(900, { agent: "personal / listener" });
  const poster = await connect("poster", await accessToken(900, { agent: "personal / poster" }));
  const room = { project: "demo", channel: "first-exchange" };
  try {
    expect((await poster.client.callTool({ name: "bus_post", arguments: { ...room, body: "hi" } })).isError).toBeFalsy();
    expect(await whoami(listener)).toEqual({ workspaceId: "personal", agentId: "listener" });
  } finally {
    await poster.client.close();
  }
}, 20000);
