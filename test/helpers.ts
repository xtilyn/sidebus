import { env } from "cloudflare:workers";
import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, vi } from "vitest";
import accountsMigration from "../migrations/0004_accounts.sql?raw";
import manageMigration from "../migrations/0007_agent_manage.sql?raw";
import worker from "../src/index";

export type Bindings = Parameters<typeof worker.fetch>[1];
export const bindings = env as Bindings & { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] };
export const base = new URL(bindings.MCP_RESOURCE);
const redirectUri = "http://localhost:4000/callback";

export const request: typeof fetch = (input, init) =>
  worker.fetch(new Request(input, init), bindings, createExecutionContext());

function form(values: Record<string, string>): RequestInit {
  return { method: "POST", body: new URLSearchParams(values) };
}

export type SignInOptions = {
  /** The GitHub profile the simulated /user call returns. */
  login?: string;
  createdAt?: string;
  /** Sends the requests, for example requestWith({ SIGNUP_MODE: "open" }). */
  send?: typeof fetch;
};

type Authorized = { callback: Response; cookie: string; state: string; finish: (location: string) => Promise<string> };

/** The origins and schemes a page's forms may lead to, redirects included, by its form-action policy. */
export function formTargets(page: Response): string[] {
  return /form-action ([^;]*)/.exec(page.headers.get("Content-Security-Policy") ?? "")?.[1].split(" ") ?? [];
}

/** The GitHub token revocations the simulated GitHub received, after each /user lookup. */
export const revokedGitHubTokens: { method?: string; authorization: string | null; body: unknown }[] = [];

/** Runs one step with a simulated GitHub that answers for this user. */
export async function withGitHub<T>(githubId: number, options: SignInOptions, step: () => Promise<T>): Promise<T> {
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "test-upstream-token" });
    if (url === "https://api.github.com/applications/test-id/token") {
      const { method, headers, body } = init ?? {};
      revokedGitHubTokens.push({ method, authorization: new Headers(headers).get("Authorization"), body });
      return new Response(null, { status: 204 });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({
        id: githubId, login: options.login ?? `user${githubId}`, created_at: options.createdAt ?? "2015-01-01T00:00:00Z",
      });
    }
    throw new Error(`Unexpected upstream fetch to ${url}`);
  }));
  try {
    return await step();
  } finally {
    vi.unstubAllGlobals();
  }
}

/** Runs the OAuth flow up to and including /callback with a simulated GitHub, and returns its response. */
export async function authorize(githubId: number, options: SignInOptions = {}): Promise<Authorized> {
  const send = options.send ?? request;
  const registration = await send(new URL("/register", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
  });
  expect(registration.status).toBe(201);
  const { client_id } = await registration.json<{ client_id: string }>();
  const verifier = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const authorizeUrl = new URL("/authorize", base);
  authorizeUrl.search = new URLSearchParams({
    client_id, redirect_uri: redirectUri, state: "test-client-state", response_type: "code",
    resource: base.href, code_challenge: challenge, code_challenge_method: "S256",
  }).toString();
  const consent = await send(authorizeUrl);
  expect(consent.status).toBe(200);
  const cookie = consent.headers.get("Set-Cookie")?.split(";")[0] ?? "";
  const state = cookie.match(/^bus_([a-f0-9]{64})=/)?.[1];
  expect(state).toBeDefined();
  const approval = new URL(`/authorize?state=${state}`, base);
  const forged = await send(approval, { method: "POST", headers: { Cookie: cookie, Origin: "https://wrong.example" } });
  expect(forged.status).toBe(403);
  const upstream = await send(approval, { method: "POST", headers: { Cookie: cookie, Origin: base.origin } });
  expect(upstream.status).toBe(302);
  // A browser stops the approval unless the page allows every redirect after it: GitHub, then the client.
  expect(formTargets(consent)).toEqual([
    "'self'", new URL(upstream.headers.get("Location")!).origin, new URL(redirectUri).origin,
  ]);
  expect(new URL(upstream.headers.get("Location")!).searchParams.get("state")).toBe(state);
  const callback = await withGitHub(githubId, options, () =>
    send(new URL(`/callback?state=${state}&code=upstream-code`, base), { headers: { Cookie: cookie } }));
  const finish = async (location: string) => {
    const code = new URL(location).searchParams.get("code");
    expect(code).toBeTruthy();
    const token = await send(new URL("/token", base), form({
      grant_type: "authorization_code", client_id, redirect_uri: redirectUri,
      code: code!, code_verifier: verifier, resource: base.href,
    }));
    expect(token.status).toBe(200);
    return (await token.json<{ access_token: string }>()).access_token;
  };
  return { callback, cookie, state: state!, finish };
}

/** The agents on a picker page, as "workspace / agent" labels in the order of their form values. */
export function pickerChoices(html: string): string[] {
  return [...html.matchAll(/value="(\d+)"[^>]*>\s*([^<]+?)\s*<\/label>/g)].map((match) => match[2]);
}

/** Posts a picker choice the way the browser form does. */
export function pick(authorized: Pick<Authorized, "cookie" | "state">, choice: string, init: RequestInit = {}, send = request) {
  return send(new URL(`/authorize/agent?state=${authorized.state}`, base), {
    method: "POST", body: new URLSearchParams({ agent: choice }), ...init,
    headers: { Cookie: authorized.cookie, Origin: base.origin, ...init.headers },
  });
}

/**
 * Signs in and returns an MCP access token. With several agents, `agent` chooses one on the
 * picker by its "workspace / agent" label.
 */
export async function accessToken(githubId: number, options: SignInOptions & { agent?: string } = {}): Promise<string> {
  const authorized = await authorize(githubId, options);
  let { callback } = authorized;
  if (callback.status === 200) {
    const choices = pickerChoices(await callback.text());
    const index = options.agent === undefined ? -1 : choices.indexOf(options.agent);
    expect(index, `pick ${options.agent} from ${choices.join(", ")}`).toBeGreaterThanOrEqual(0);
    callback = await pick(authorized, String(index), {}, options.send);
  }
  expect(callback.status).toBe(302);
  return authorized.finish(callback.headers.get("Location")!);
}

export async function connect(agent: string, token: string) {
  const client = new Client({ name: agent, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(base, {
    fetch: request,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return { client, transport };
}

export const migrate = () => applyD1Migrations(bindings.CONTROL, bindings.TEST_MIGRATIONS);

/** The operator's approval, which lets a GitHub account sign up in any SIGNUP_MODE. */
export async function approve(githubId: number) {
  await migrate();
  await bindings.CONTROL.prepare(
    "INSERT INTO signup_requests (user_id, requested_at, approved_at) VALUES (?, 1, 1)",
  ).bind(String(githubId)).run();
}

export async function seed(workspace: string, statements: string[]) {
  await migrate();
  await bindings.CONTROL.batch([
    bindings.CONTROL.prepare("INSERT INTO workspaces (id) VALUES (?)").bind(workspace),
    bindings.CONTROL.prepare("INSERT INTO projects (workspace_id, id) VALUES (?, 'demo')").bind(workspace),
    ...statements.map((sql) => bindings.CONTROL.prepare(sql)),
    // Tests still link agents through the legacy agents.github_user_id column. The 0004_accounts
    // backfill turns each linked account into a user that owns its agent and the workspace.
    ...legacyBackfill.map((sql) => bindings.CONTROL.prepare(sql)),
    // Seeded agents stand for ones that existed before 0007, which keep the workspace tools.
    bindings.CONTROL.prepare(manageBackfill),
  ]);
}

/**
 * The backfill statements of 0004_accounts, read from the migration itself so the suites run the
 * real SQL: everything after its "-- Backfill:" comment, one statement per semicolon.
 */
const legacyBackfill = accountsMigration.slice(accountsMigration.indexOf("-- Backfill:"))
  .split("\n").filter((line) => !line.startsWith("--")).join("\n")
  .split(";").map((sql) => sql.trim()).filter(Boolean);

/** The UPDATE of 0007_agent_manage, read from the migration itself. */
const manageBackfill = manageMigration.slice(manageMigration.indexOf("UPDATE agents")).split(";")[0];

/** Sends a request to the worker with some bindings replaced, such as rotated secrets. */
export function requestWith(overrides: Partial<Bindings>): typeof fetch {
  return (input, init) => worker.fetch(new Request(input, init), { ...bindings, ...overrides }, createExecutionContext());
}
