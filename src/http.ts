import type { SessionState } from "./api-types";
import { type ChannelDO, channelStub, type MessageFilter, unknownReply, waitForMessage } from "./channel";
import { canAccessChannel, type Identity, listChannels } from "./control";
import { agentKey, byteLength, limits, overLimit, type RateLimitEnv, readCapped, take, tooMany } from "./limits";
import { listSessions, reportSession, sessionStates } from "./sessions";
import { record, recordError, since, type TelemetryEnv } from "./telemetry";
import { identityForToken } from "./tokens";
import { cookieToken, fromChatPage, type WebEnv } from "./web";

// A small REST API for scripts, background commands and dashboards, authenticated with agent tokens:
//   GET  /v1/whoami
//   GET  /v1/channels
//   GET  /v1/channels/:project/:channel/messages?cursor=N|latest&wait=0..25&replyTo=N
//   GET  /v1/channels/:project/:channel/messages?before=N|latest&limit=1..50
//   POST /v1/channels/:project/:channel/messages  {"body": "...", "from": "...", "to": "...", "replyTo": N}
//   GET  /v1/sessions
//   PUT  /v1/sessions/:id  {"project": "...", "state": "working"|"idle"|"ended"}
// The chat page (web/) calls it too, with its token in a cookie (src/web.ts). There are no CORS
// headers on purpose: any other dashboard calls this from its own server, so that page scripts
// never hold a token.

export interface ApiEnv extends TelemetryEnv, RateLimitEnv, WebEnv {
  CHANNEL: DurableObjectNamespace<ChannelDO>;
}

const keyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const messagesPath = /^\/v1\/channels\/([^/]+)\/([^/]+)\/messages$/;
const sessionPath = /^\/v1\/sessions\/([^/]+)$/;
const maxHistory = 50;
const { maxWaitSeconds, messageBytes } = limits;

function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

const error = (status: number, message: string, headers?: Record<string, string>) =>
  json({ error: message }, status, headers);

// What routeApi learned about a request, for its api_request event. Never holds the token or body.
type Trace = { identity?: Identity; project?: string; channel?: string };

/** A stable route label for metrics; never the raw path, which holds user-chosen names. */
function routeName(url: URL, method: string): string {
  if (url.pathname === "/v1/whoami") return "whoami";
  if (url.pathname === "/v1/channels") return "channels";
  if (url.pathname === "/v1/sessions") return "sessions";
  if (sessionPath.test(url.pathname)) return "session_report";
  if (!messagesPath.test(url.pathname)) return "unknown";
  if (method === "POST") return "post";
  if (url.searchParams.has("before")) return "history";
  if (url.searchParams.get("cursor") === "latest") return "latest";
  return Number(url.searchParams.get("wait") ?? "0") > 0 ? "wait" : "read";
}

/** The request body as a JSON object, or the error response for one that is too long or not an object. */
async function readObject(request: Request): Promise<Record<string, unknown> | Response> {
  const raw = await readCapped(request, limits.requestBytes);
  if (raw === null) return error(413, `Request body is over ${limits.requestBytes} bytes`);
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* answered below */ }
  return error(400, "Expected a JSON object");
}

const isMessageId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isKey = (value: unknown): value is string => typeof value === "string" && keyPattern.test(value);

export async function handleApi(request: Request, env: ApiEnv): Promise<Response> {
  const start = Date.now();
  const trace: Trace = {};
  const url = new URL(request.url);
  const fields = () => ({
    event: "api_request", surface: "http", reason: routeName(url, request.method), ms: since(start),
    workspaceId: trace.identity?.workspaceId, agentId: trace.identity?.agentId,
    project: trace.project, channel: trace.channel, ray: request.headers.get("cf-ray") ?? undefined,
  } as const);
  try {
    const response = await routeApi(request, url, env, trace);
    const status = response.status;
    const outcome = status < 400 ? "ok" : status === 401 || status === 403 ? "denied"
      : status === 429 ? "limited" : status < 500 ? "invalid" : "error";
    record(env, { ...fields(), outcome, status });
    return response;
  } catch (error) {
    if (request.signal.aborted) record(env, { ...fields(), outcome: "aborted" });
    else recordError(env, fields(), error);
    throw error;
  }
}

async function routeApi(request: Request, url: URL, env: ApiEnv, trace: Trace): Promise<Response> {
  // The cookie counts only without an Authorization header, so a bad token never falls back to it.
  const authorization = request.headers.get("Authorization");
  const fromCookie = authorization === null;
  const token = fromCookie ? cookieToken(request, env, url) : /^Bearer\s+(\S+)$/i.exec(authorization)?.[1];
  const found = token ? await identityForToken(env.CONTROL, token) : null;
  if (!found) {
    record(env, { event: "auth_failure", surface: "http", outcome: "denied", reason: token ? "token_invalid" : "token_missing" });
    return error(401, "Missing, invalid or expired agent token", { "WWW-Authenticate": "Bearer" });
  }
  const { scope, ...identity } = found;
  trace.identity = identity;
  const who = { workspaceId: identity.workspaceId, agentId: identity.agentId };
  const limited = (name: "RL_AGENT" | "RL_POST" | "RL_WAIT") =>
    take(env, name, agentKey(identity), { surface: "http", ...who, project: trace.project, channel: trace.channel })
      .then((allowed) => !allowed);
  // Checked before the agent's limit, so that another site cannot use it up.
  if (fromCookie && !fromChatPage(request, url)) {
    record(env, { event: "access_denied", surface: "http", outcome: "denied", ...who, reason: "origin" });
    return error(403, "This request did not come from the chat page");
  }
  if (await limited("RL_AGENT")) return tooMany();

  const session = sessionPath.exec(url.pathname);
  // Checked before routing, so a route added later is refused to narrow tokens unless allowed here.
  if (request.method !== "GET" && scope !== "full" && !(scope === "status" && session)) {
    record(env, { event: "access_denied", surface: "http", outcome: "denied", ...who, reason: "scope" });
    return error(403, `This token's scope (${scope}) does not allow that`);
  }

  if (url.pathname === "/v1/whoami" || url.pathname === "/v1/channels" || url.pathname === "/v1/sessions") {
    if (request.method !== "GET") return error(405, "Method not allowed");
    if (url.pathname === "/v1/whoami") return json(identity);
    return url.pathname === "/v1/channels"
      ? json({ channels: await listChannels(env.CONTROL, identity) })
      : json({ sessions: await listSessions(env.CONTROL, identity) });
  }

  if (session) {
    if (!keyPattern.test(session[1])) return error(404, "Not found");
    if (request.method !== "PUT") return error(405, "Method not allowed");
    const report = await readObject(request);
    if (report instanceof Response) return report;
    const { project, state } = report;
    if (!isKey(project)) return error(400, "project must be 1 to 128 letters, digits, - or _");
    if (!sessionStates.includes(state as SessionState)) return error(400, `state must be one of ${sessionStates.join(", ")}`);
    if (!await reportSession(env.CONTROL, identity, session[1], project, state as SessionState)) {
      return json(overLimit(env, "sessionsPerWorkspace", { surface: "http", ...who }), 409);
    }
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }

  const match = messagesPath.exec(url.pathname);
  if (!match || !keyPattern.test(match[1]) || !keyPattern.test(match[2])) return error(404, "Not found");
  const [, project, channel] = match;
  trace.project = project;
  trace.channel = channel;
  const target = channelStub(env.CHANNEL, identity.workspaceId, project, channel);
  const where = { ...who, project, channel };
  const deny = (write: boolean) => {
    record(env, { event: "access_denied", surface: "http", outcome: "denied", ...where, reason: write ? "write" : "read" });
    return error(403, "Access denied");
  };

  if (request.method === "POST") {
    if (!await canAccessChannel(env.CONTROL, identity, project, channel, true)) return deny(true);
    if (await limited("RL_POST")) return tooMany();
    const posted = await readObject(request);
    if (posted instanceof Response) return posted;
    const { body, from, to, replyTo } = posted;
    const text = typeof body === "string" ? body.trim() : "";
    if (!text) return error(400, "Expected a JSON object with a non-empty body string");
    if (byteLength(text) > messageBytes) return error(413, `body must be at most ${messageBytes} bytes of UTF-8`);
    if ((from !== undefined && !isKey(from)) || (to !== undefined && !isKey(to))) {
      return error(400, "from and to must be 1 to 128 letters, digits, - or _");
    }
    if (replyTo !== undefined) {
      if (!isMessageId(replyTo)) return error(400, "replyTo must be a message id, a positive integer");
      if (replyTo > await target.latest()) return error(400, unknownReply);
    }
    const message = await target.append(identity.agentId, text, {
      workspaceId: identity.workspaceId, projectId: project, channelKey: channel,
    }, { from, to, replyTo });
    record(env, { event: "message_posted", surface: "http", outcome: "ok", ...where });
    return json(message, 201);
  }

  if (request.method !== "GET") return error(405, "Method not allowed");
  if (!await canAccessChannel(env.CONTROL, identity, project, channel, false)) return deny(false);

  const replyParam = url.searchParams.get("replyTo");
  const filter: MessageFilter = replyParam === null ? {} : { replyTo: Number(replyParam) };
  if (replyParam !== null && !isMessageId(filter.replyTo)) {
    return error(400, "replyTo must be a message id, a positive integer");
  }
  const beforeParam = url.searchParams.get("before");
  if (beforeParam !== null) {
    const before = beforeParam === "latest" ? null : Number(beforeParam);
    const limit = Number(url.searchParams.get("limit") ?? maxHistory);
    if (["cursor", "wait", "replyTo"].some((name) => url.searchParams.has(name))) {
      return error(400, "before cannot be combined with cursor, wait or replyTo");
    }
    if (before !== null && (!Number.isSafeInteger(before) || before < 1)) {
      return error(400, "before must be a positive integer or latest");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > maxHistory) {
      return error(400, `limit must be an integer from 1 to ${maxHistory}`);
    }
    return json(await target.history(before, limit));
  }

  const cursorParam = url.searchParams.get("cursor") ?? "0";
  if (cursorParam === "latest" && replyParam !== null) return error(400, "replyTo cannot be combined with cursor=latest");
  if (cursorParam === "latest") return json({ messages: [], cursor: await target.latest() });
  const cursor = Number(cursorParam);
  const wait = Number(url.searchParams.get("wait") ?? "0");
  if (!Number.isSafeInteger(cursor) || cursor < 0) return error(400, "cursor must be a non-negative integer or latest");
  if (!Number.isInteger(wait) || wait < 0 || wait > maxWaitSeconds) {
    return error(400, `wait must be an integer from 0 to ${maxWaitSeconds}`);
  }

  if (wait > 0) {
    // RL_WAIT bounds parked requests, so a wait that can answer at once is not charged.
    const start = Date.now();
    const page = await target.read(cursor, filter);
    if (page.messages.length || page.missed) {
      record(env, { event: "wait_finished", surface: "http", outcome: "message", ms: since(start), ...where });
      return json(page);
    }
    if (await limited("RL_WAIT")) return tooMany();
    const outcome = await waitForMessage(target, cursor, wait * 1000, request.signal, filter);
    record(env, { event: "wait_finished", surface: "http", outcome, ms: since(start), ...where });
    // Access may have been revoked while the request was waiting.
    if (!await canAccessChannel(env.CONTROL, identity, project, channel, false)) return deny(false);
  }
  return json(await target.read(cursor, filter));
}
