import { type Event, record, type TelemetryEnv } from "./telemetry";

// Every limit lives here, so the docs (docs/limits.md), the code and the tests agree on one set of numbers.
// Time-based rates come from Workers Rate Limiting bindings (see wrangler.jsonc) and return 429;
// hard caps are enforced where they are atomic (a single D1 statement, or inside a ChannelDO)
// and return limit_exceeded (409), because retrying never helps with a cap.

export const limits = {
  messageBytes: 8192, // UTF-8 bytes per message body
  requestBytes: 65_536, // HTTP API and MCP request bodies
  messagesPerChannel: 5_000, // past this the oldest are trimmed, and readers see missed: true
  webhooksPerChannel: 10, // all agents together
  webhooksPerAgentPerChannel: 5,
  tokensPerAgent: 20, // active agent tokens
  // Revoked tokens and agents are kept for a while (agents for good), so creation is also capped
  // per day: otherwise a create-and-revoke loop could fill the shared D1 database.
  tokensPerAgentPerDay: 50, // created in the last 24 hours, revoked or not
  agentRevocationsPerUserPerDay: 10, // agents revoked in the last 24 hours block new ones past this
  // Workspace objects, checked by the conditional INSERTs in src/workspace.ts.
  agentsPerUserPerWorkspace: 10, // active agents one user owns in one workspace
  projectsPerWorkspace: 20,
  channelsPerWorkspace: 50,
  maxWaitSeconds: 25, // bus_wait and ?wait=
  // Session status, for dashboards (src/sessions.ts).
  sessionsPerWorkspace: 100,
  sessionTaskLength: 200, // characters
  sessionLiveSeconds: 180, // a session not heard from for this long is no longer live; clients report every minute
  endedSessionPurgeAfterDays: 1,
  sessionPurgeAfterDays: 7, // since it was last heard from
  // Dynamic client registration, which stores each client in KV.
  registrationBytes: 8192,
  registrationRedirectUris: 5,
  clientNameLength: 100,
  clientRegistrationTtlSeconds: 30 * 86_400,
  // Revoked or expired agent tokens are deleted this long after they stopped working.
  tokenPurgeAfterDays: 30,
} as const;

export type LimitName = keyof typeof limits;

/**
 * Workers Rate Limiting bindings, all with a 60-second period. Each is optional: a deployment
 * without one skips that limit, so self-hosters can run without them.
 *   RL_IP       every request, per client IP (see ipKey)
 *   RL_AUTH_IP  /authorize, /callback, /login, /token and /register, per client IP
 *   RL_AGENT    every MCP and HTTP API request, per agent; also webhook deliveries, per workspace
 *   RL_POST     bus_post and HTTP POST, per agent
 *   RL_WAIT     bus_wait and HTTP GET with wait > 0 that would park, per agent
 */
export type RateLimitName = "RL_IP" | "RL_AUTH_IP" | "RL_AGENT" | "RL_POST" | "RL_WAIT";
export type RateLimitEnv = TelemetryEnv & { [name in RateLimitName]?: RateLimit };

// The binding only reports success, so the retry time is its whole period.
export const retryAfterSeconds = 60;

type Where = Pick<Event, "surface" | "workspaceId" | "agentId" | "project" | "channel">;

/** Charges one request against a limiter. False, and a rate_limited event, when it is over the limit. */
export async function take(env: RateLimitEnv, name: RateLimitName, key: string, where: Where): Promise<boolean> {
  const binding = env[name];
  if (!binding) return true;
  if ((await binding.limit({ key })).success) return true;
  // The key can be an IP address, so only the limiter's name is logged.
  record(env, { event: "rate_limited", outcome: "limited", status: 429, reason: name, ...where });
  return false;
}

/** The per-agent key: agent ids are only unique within a workspace. */
export const agentKey = (identity: { workspaceId: string; agentId: string }) =>
  `${identity.workspaceId}:${identity.agentId}`;

/**
 * The per-IP key. An IPv6 client usually holds a whole /64 and can pick a new source address
 * for every request, so IPv6 addresses share one bucket per /64. IPv4 addresses are used as is.
 */
export function ipKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  // An IPv4-mapped address is one IPv4 client, not a share of the ::ffff:0:0/96 block.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const address = ip.split("%")[0];
  const [head, tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = address.includes("::") && tail ? tail.split(":") : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const hextets = address.includes("::") ? [...left, ...Array(missing).fill("0"), ...right] : left;
  const prefix = hextets.slice(0, 4).map((part) => (part || "0").toLowerCase().replace(/^0+(?=.)/, ""));
  return `ip6:${prefix.join(":")}::/64`;
}

/** A 429 for the HTTP API, the MCP transport and the OAuth endpoints. */
export function tooMany(): Response {
  return Response.json({ error: "rate_limited", retryAfterSeconds }, {
    status: 429, headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" },
  });
}

/** The body of a limit_exceeded error, and its event. */
export function overLimit(env: TelemetryEnv, limit: LimitName, where: Where, status = 409) {
  record(env, { event: "limit_exceeded", outcome: "rejected", status, reason: limit, ...where });
  return { error: "limit_exceeded" as const, limit, max: limits[limit] };
}

export const byteLength = (text: string) => new TextEncoder().encode(text).length;

/**
 * Reads a request body, or returns null when it is longer than `max` bytes. A declared
 * Content-Length is checked first; otherwise the stream is read only until it passes the cap.
 */
export async function readCappedBytes(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** readCappedBytes as UTF-8 text. */
export async function readCapped(request: Request, max: number): Promise<string | null> {
  const bytes = await readCappedBytes(request, max);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}
