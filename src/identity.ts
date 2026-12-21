import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { type AccountsEnv, agentsForUser, type SignInRefusal, signIn } from "./accounts";
import type { Identity } from "./control";
import { legalPage, legalPagesOn } from "./legal";
import { readCapped } from "./limits";
import { record, type TelemetryEnv } from "./telemetry";
import { createToken } from "./tokens";
import { fromThisOrigin, readCookie, sessionCookie, signOut, type WebEnv, webOn, webSession } from "./web";

export interface OAuthEnv extends TelemetryEnv, AccountsEnv, WebEnv {
  OAUTH_KV: KVNamespace;
  MCP_RESOURCE: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

// request is the MCP client's authorization request, or null when the chat page started the sign-in.
type Flow = { request: AuthRequest | null; browser: string; verifier: string; approved: boolean };
// A user with several agents picks one after GitHub sign-in. Kept under github-pick:<state>.
type Pick = { request: AuthRequest | null; browser: string; userId: string; agents: Identity[] };

const lifetime = 300;
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
  n.toString(16).padStart(2, "0")).join("");

function flowCookie(state: string, secure: boolean) {
  return `${secure ? "__Host-" : ""}bus_${state}`;
}

function browserCookie(name: string, value: string, secure: boolean, maxAge: number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

function redirect(location: string, ...cookies: string[]) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

async function githubSignInUrl(clientId: string, callback: string, state: string, verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const github = new URL("https://github.com/login/oauth/authorize");
  github.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    allow_signup: "false",
  }).toString();
  return github.href;
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/**
 * The CSP source for a client's redirect URI: its origin, or just its scheme for a private-use URI
 * (cursor://...) or a host CSP cannot express (an IPv6 literal). The strict pattern also keeps
 * anything in the URI from adding to the policy.
 */
export function redirectSource(redirectUri: string): string {
  const { origin, protocol } = new URL(redirectUri);
  return /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/.test(origin) ? origin : protocol;
}

/**
 * Browsers apply form-action to every redirect that follows a form post, so formTargets must list
 * each origin the form can lead to besides this one; otherwise the sign-in stops on this page.
 */
function page(html: string, formTargets: string[], cookie?: string) {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      `default-src 'none'; frame-ancestors 'none'; form-action ${["'self'", ...formTargets].join(" ")}; base-uri 'none'`,
    "Referrer-Policy": "same-origin",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">${html}</html>`, { headers });
}

const refusals: Record<SignInRefusal, string> = {
  user_suspended: "This account is suspended",
  invite_only: "Sign-up is invite-only on this server",
  waitlisted: "You are on the waitlist. You can sign in once your request is approved.",
  account_too_new: "This GitHub account is too new to sign up",
  no_agent_identity: "This GitHub account has no active agent",
};

/** Deletes an OAuth app token at GitHub (DELETE /applications/{client_id}/token). Never throws. */
async function revokeGitHubToken(env: OAuthEnv, accessToken: string): Promise<void> {
  let status = 0;
  try {
    const client = encodeURIComponent(env.GITHUB_CLIENT_ID ?? "");
    const response = await fetch(`https://api.github.com/applications/${client}/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "sidebus",
      },
      body: JSON.stringify({ access_token: accessToken }),
    });
    status = response.status;
    await response.body?.cancel();
    if (response.ok) return;
  } catch {
    // A network error is reported below with status 0.
  }
  record(env, { event: "auth_failure", surface: "oauth", outcome: "error", status, reason: "github_revoke_failed" });
}

// The picker form posts one small field; anything larger is not a real picker submission.
const pickerBodyBytes = 1024;

export const githubOAuth = {
  async fetch(
    request: Request, env: OAuthEnv & { OAUTH_PROVIDER: OAuthHelpers }, ctx?: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const legal = legalPage(url.pathname, env, env.MCP_RESOURCE);
      if (legal) return legal;
    }
    const webPath = webOn(env) && (url.pathname === "/login" || url.pathname === "/logout");
    if (!webPath && url.pathname !== "/authorize" && url.pathname !== "/authorize/agent" && url.pathname !== "/callback") {
      return new Response("Not found", { status: 404 });
    }
    // A sign-in failure is logged with a fixed reason only: never the code, state, cookie or GitHub token.
    const refuse = (status: number, reason: string, text: string) => {
      record(env, { event: "auth_failure", surface: "oauth", outcome: status >= 500 ? "error" : "denied", status, reason });
      return new Response(text, { status });
    };
    const origin = new URL(env.MCP_RESOURCE).origin;
    const secure = url.protocol === "https:";
    if (url.origin !== origin || (!secure && url.hostname !== "localhost")) {
      return refuse(400, "invalid_origin", "Invalid OAuth origin");
    }
    if (webPath) {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (!fromThisOrigin(request, url)) return refuse(403, "invalid_origin", "This request did not come from the chat page");
    }
    if (url.pathname === "/logout") {
      const { response, identity } = await signOut(request, env, url);
      if (identity) {
        record(env, {
          event: "token_revoked", surface: "oauth", outcome: "ok", reason: "web",
          workspaceId: identity.workspaceId, agentId: identity.agentId,
        });
      }
      return response;
    }
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return refuse(503, "github_not_configured", "GitHub sign-in is not configured");
    }
    const callback = `${origin}/callback`;

    // The chat page's sign-in button. There is no client to approve, so it goes straight to GitHub.
    if (url.pathname === "/login") {
      const state = random();
      const flow: Flow = { request: null, browser: random(), verifier: random(), approved: true };
      await env.OAUTH_KV.put(`github-flow:${state}`, JSON.stringify(flow), { expirationTtl: lifetime });
      return redirect(await githubSignInUrl(env.GITHUB_CLIENT_ID, callback, state, flow.verifier),
        browserCookie(flowCookie(state, secure), flow.browser, secure, lifetime));
    }

    if (url.pathname === "/authorize" && request.method === "GET") {
      // An MCP client always opens this page from outside. The chat page shares this origin, so
      // refusing it here means a script that got into that page could not approve a client.
      if (request.headers.get("Sec-Fetch-Site") === "same-origin") {
        return refuse(403, "same_origin_authorize", "Open this page from your MCP client");
      }
      let auth: AuthRequest;
      try {
        auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      } catch {
        return refuse(400, "invalid_authorization_request", "Invalid OAuth authorization request");
      }
      const client = await env.OAUTH_PROVIDER.lookupClient(auth.clientId);
      if (!client) return refuse(400, "unknown_client", "Unknown MCP client");
      const state = random();
      const browser = random();
      const flow: Flow = { request: auth, browser, verifier: random(), approved: false };
      await env.OAUTH_KV.put(`github-flow:${state}`, JSON.stringify(flow), { expirationTtl: lifetime });
      return page(`
        <title>Connect to sidebus</title>
        <h1>Connect to sidebus</h1>
        <p>Allow ${escapeHtml(client.clientName ?? "this client")} to access your agent channels?</p>
        <p>The client will receive the authorization at <code>${escapeHtml(auth.redirectUri)}</code>.</p>
        <form method="post" action="/authorize?state=${state}">
          <button type="submit">Approve and sign in with GitHub</button>
        </form>${legalPagesOn(env) ? `
        <p>By continuing you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy note</a>.</p>` : ""}`,
        // GitHub answers at once for a user who already authorized the app, so the same chain of
        // redirects can run through /callback to the client.
        ["https://github.com", redirectSource(auth.redirectUri)],
        browserCookie(flowCookie(state, secure), browser, secure, lifetime));
    }

    const state = url.searchParams.get("state");
    if (!state || !/^[a-f0-9]{64}$/.test(state)) return refuse(400, "invalid_state", "Invalid OAuth state");
    const name = flowCookie(state, secure);
    const browser = readCookie(request, name);
    const complete = async (auth: AuthRequest | null, userId: string, identity: Identity) => {
      const flowDone = browserCookie(name, "", secure, 0);
      if (!auth) {
        const created = await createToken(env.CONTROL, identity, webSession.label, webSession.days);
        if ("exceeded" in created) {
          return refuse(409, created.exceeded, created.exceeded === "tokensPerAgent"
            ? `${identity.agentId} already has the most active tokens an agent can have. Ask your agent to list its tokens `
              + "and revoke one you no longer use, then sign in again."
            : `${identity.agentId} has created too many tokens today. Try again tomorrow.`);
        }
        record(env, { event: "signin", surface: "oauth", outcome: "ok", ...identity, reason: "web", tokenId: created.tokenId });
        return redirect("/", flowDone, sessionCookie(url, created.token));
      }
      record(env, { event: "signin", surface: "oauth", outcome: "ok", ...identity });
      // userId stays the GitHub id: revoking a user's grants later looks them up by it. The
      // workspace in metadata (stored unencrypted) lets workspace deletion revoke only its grants.
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: auth, userId, metadata: { workspaceId: identity.workspaceId }, scope: auth.scope, props: identity,
      });
      return redirect(redirectTo, flowDone);
    };

    // The agent picker reuses the state, browser cookie and Origin checks of the approval step.
    if (url.pathname === "/authorize/agent") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      const pickKey = `github-pick:${state}`;
      const pick = browser ? await env.OAUTH_KV.get<Pick>(pickKey, "json") : null;
      if (!pick || browser !== pick.browser) return refuse(400, "invalid_flow", "Expired or invalid OAuth flow");
      if (request.headers.get("Origin") !== origin) return refuse(403, "invalid_approval", "Invalid approval");
      const body = await readCapped(request, pickerBodyBytes);
      const choice = body === null ? "" : new URLSearchParams(body).get("agent") ?? "";
      const chosen = /^\d{1,2}$/.test(choice) ? pick.agents[Number(choice)] : undefined;
      if (!chosen) return refuse(400, "invalid_agent", "Choose one of the listed agents");
      await env.OAUTH_KV.delete(pickKey);
      // Check again: the agent may have been revoked, or its workspace suspended, since the list was shown.
      const [identity] = await agentsForUser(env.CONTROL, pick.userId, chosen);
      if (!identity) return refuse(403, "invalid_agent", "That agent is no longer available");
      return complete(pick.request, pick.userId, identity);
    }

    const key = `github-flow:${state}`;
    const flow = browser ? await env.OAUTH_KV.get<Flow>(key, "json") : null;
    if (!flow || browser !== flow.browser) return refuse(400, "invalid_flow", "Expired or invalid OAuth flow");

    if (url.pathname === "/authorize" && request.method === "POST") {
      if (request.headers.get("Origin") !== origin || flow.approved) {
        return refuse(403, "invalid_approval", "Invalid approval");
      }
      await env.OAUTH_KV.put(key, JSON.stringify({ ...flow, approved: true }), { expirationTtl: lifetime });
      return redirect(await githubSignInUrl(env.GITHUB_CLIENT_ID, callback, state, flow.verifier));
    }

    if (url.pathname !== "/callback" || request.method !== "GET") {
      return new Response("Method not allowed", { status: 405 });
    }
    const code = url.searchParams.get("code");
    if (!flow.approved || !code) return refuse(400, "signin_incomplete", "GitHub sign-in was not completed");
    await env.OAUTH_KV.delete(key);

    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        redirect_uri: callback,
        code,
        code_verifier: flow.verifier,
      }),
    });
    const token = tokenResponse.ok ? await tokenResponse.json<{ access_token?: string }>() : null;
    if (!token?.access_token) return refuse(502, "github_exchange_failed", "GitHub token exchange failed");
    const userResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "sidebus",
      },
    });
    const user = userResponse.ok
      ? await userResponse.json<{ id?: number; login?: unknown; created_at?: unknown }>()
      : null;
    // The GitHub token was only needed for that lookup. Revoking it means this server keeps no
    // working GitHub credential. Best-effort: a GitHub error must not fail the sign-in.
    const revoked = revokeGitHubToken(env, token.access_token);
    if (ctx) ctx.waitUntil(revoked);
    else await revoked;
    if (!Number.isSafeInteger(user?.id)) return refuse(502, "github_lookup_failed", "GitHub identity lookup failed");
    const userId = String(user?.id);
    const createdAt = typeof user?.created_at === "string" ? Date.parse(user.created_at) : NaN;
    const result = await signIn(env.CONTROL, env, {
      id: userId,
      login: typeof user?.login === "string" ? user.login : "",
      createdAt: Number.isFinite(createdAt) ? createdAt : null,
    });
    if ("refused" in result) {
      if (result.refused === "waitlisted") {
        record(env, { event: "signup", surface: "oauth", outcome: "denied", status: 403, reason: "waitlisted" });
      }
      return refuse(403, result.refused, refusals[result.refused]);
    }
    // Only the random workspace id: the first agent's id is the GitHub login, which this event never carries.
    if (result.created) {
      record(env, { event: "signup", surface: "oauth", outcome: "ok", workspaceId: result.created.workspaceId });
    }
    if (result.agents.length === 1) return complete(flow.request, userId, result.agents[0]);

    const pick: Pick = { request: flow.request, browser: flow.browser, userId, agents: result.agents };
    await env.OAUTH_KV.put(`github-pick:${state}`, JSON.stringify(pick), { expirationTtl: lifetime });
    const options = result.agents.map(({ workspaceId, agentId }, index) => `
          <p><label><input type="radio" name="agent" value="${index}"${index === 0 ? " checked" : ""}>
          ${escapeHtml(workspaceId)} / ${escapeHtml(agentId)}</label></p>`).join("");
    const usage = flow.request
      ? "This client will act as the agent you choose. To run several agents, add one MCP server entry for each."
      : "The chat page will act as the agent you choose. To use another one, sign out and sign in again.";
    return page(`
        <title>Choose an agent</title>
        <h1>Choose an agent</h1>
        <p>${usage}</p>
        <form method="post" action="/authorize/agent?state=${state}">${options}
          <button type="submit">Continue</button>
        </form>`, flow.request ? [redirectSource(flow.request.redirectUri)] : [], browserCookie(name, flow.browser, secure, lifetime)); // Fresh lifetime, in step with the pick entry.
  },
};
