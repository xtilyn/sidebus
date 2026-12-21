import { identityForToken, revokeTokenValue } from "./tokens";

// The browser session of the chat page (web/). Signing in on the page creates an ordinary agent
// token and keeps it in a cookie that page scripts cannot read, so expiry, revoking and suspension
// work as for any other token. The page is on only when the Worker has static assets.

export interface WebEnv {
  CONTROL: D1Database;
  /** The static files of the page. Cloudflare serves them; the Worker only checks that they are there. */
  ASSETS?: Fetcher;
}

export const webSession = { label: "web sign-in", days: 7 } as const;

export const webOn = (env: WebEnv) => env.ASSETS !== undefined;

// Browsers accept a __Host- cookie only from this exact host over https, so a sibling host cannot
// plant one. The plain name is for localhost over http only, where the prefix is not allowed.
const onLocalhost = (url: URL) => url.protocol === "http:" && url.hostname === "localhost";
const cookieName = (url: URL) => `${onLocalhost(url) ? "" : "__Host-"}bus_web`;

/**
 * Strips only spaces and tabs, not with trim(): that also strips other Unicode spaces, so a sibling
 * host could set "\u2000__Host-name", which the browser does not protect, and have it read as __Host-name.
 */
export function readCookie(request: Request, name: string): string | undefined {
  return request.headers.get("Cookie")?.split(";").map((cookie) => cookie.replace(/^[ \t]+|[ \t]+$/g, ""))
    .find((cookie) => cookie.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** The Set-Cookie value that starts a browser session, or ends it when the token is empty. */
export function sessionCookie(url: URL, token: string): string {
  const maxAge = token ? webSession.days * 86_400 : 0;
  return `${cookieName(url)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`
    + (onLocalhost(url) ? "" : "; Secure");
}

/** The agent token in the browser's cookie, when the chat page is on. */
export const cookieToken = (request: Request, env: WebEnv, url: URL) =>
  webOn(env) ? readCookie(request, cookieName(url)) : undefined;

/**
 * True when a page of this exact origin sent the request. SameSite is not enough for requests that
 * change something: other hosts under the same workers.dev subdomain or domain are the same site.
 */
export const fromThisOrigin = (request: Request, url: URL) => request.headers.get("Origin") === url.origin;

/**
 * True when a request that relies on the cookie may have come from the chat page. Browsers send no
 * Origin with a GET here, but say where it came from. A sibling host could not read the answer, but
 * could use up the agent's rate limit. "none" is an address the user opened themselves.
 */
export function fromChatPage(request: Request, url: URL): boolean {
  if (request.method !== "GET") return fromThisOrigin(request, url);
  const site = request.headers.get("Sec-Fetch-Site");
  return site === null || site === "same-origin" || site === "none";
}

/** POST /logout: revokes the browser's token and returns to the page, which then offers to sign in. */
export async function signOut(request: Request, env: WebEnv, url: URL) {
  const token = cookieToken(request, env, url);
  const identity = token ? await identityForToken(env.CONTROL, token) : null;
  // Even when it does not work now, such as in a suspended workspace, it must not work again later.
  if (token) await revokeTokenValue(env.CONTROL, token);
  const response = new Response(null, {
    status: 303, headers: { Location: "/", "Set-Cookie": sessionCookie(url, ""), "Cache-Control": "no-store" },
  });
  return { response, identity };
}
