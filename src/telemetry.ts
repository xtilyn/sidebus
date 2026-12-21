// Structured events for Workers Logs and, when the optional USAGE binding exists, Analytics Engine.
//
// Every field is copied from a fixed allowlist, never spread from a caller's object, so message
// bodies, tokens, webhook URLs and secrets cannot reach a log line by accident. Callers pass only
// identifiers, stable reason slugs and numbers.

export type Surface = "mcp" | "http" | "webhook" | "oauth" | "channel" | "cron";

export type EventName =
  | "tool_call" | "api_request" | "message_posted" | "wait_finished" | "auth_failure" | "access_denied"
  | "signin" | "signup" | "admin_action" | "token_created" | "token_revoked" | "webhook_subscribed" | "webhook_unsubscribed"
  | "webhook_delivery" | "retention_pruned" | "maintenance" | "unhandled_error"
  // Rate limits and quotas: a time-based limit (429) and a hard cap (409).
  | "rate_limited" | "limit_exceeded";

export type Outcome =
  | "ok" | "denied" | "rejected" | "invalid" | "limited" | "error" | "aborted"
  | "message" | "timeout" | "delivered" | "retry" | "dropped" | "unsubscribed";

export type Event = {
  event: EventName;
  surface: Surface;
  outcome: Outcome;
  workspaceId?: string;
  agentId?: string;
  // User-chosen names: logs only, never Analytics Engine.
  project?: string;
  channel?: string;
  tokenId?: string; // the public 16-hex id, never the token
  status?: number;
  ms?: number;
  attempts?: number;
  count?: number;
  reason?: string; // a stable slug, never free text from a request
  host?: string; // a webhook URL's hostname only
  ray?: string; // cf-ray, to correlate with invocation logs
};

export type TelemetryEnv = { USAGE?: AnalyticsEngineDataset };

const stringFields = [
  "workspaceId", "agentId", "project", "channel", "tokenId", "reason", "host", "ray",
] as const;
const numberFields = ["status", "ms", "attempts", "count"] as const;
const warnOutcomes = new Set<Outcome>(["denied", "rejected", "invalid", "limited"]);
// Long enough for any key or slug this server produces; anything longer is cut, not trusted.
const maxString = 160;

function line(e: Event, error?: string): Record<string, string | number> {
  const out: Record<string, string | number> = { event: e.event, surface: e.surface, outcome: e.outcome };
  for (const key of stringFields) {
    const value = e[key];
    if (typeof value === "string" && value !== "") out[key] = value.slice(0, maxString);
  }
  for (const key of numberFields) {
    const value = e[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  if (error !== undefined) out.error = error;
  return out;
}

function write(env: TelemetryEnv | undefined, e: Event) {
  const usage = env?.USAGE;
  if (!usage) return; // Analytics Engine is optional; the log line is still written.
  try {
    // writeDataPoint does not block, so callers without an ExecutionContext need no waitUntil.
    // The workspace is the index, so per-workspace counts stay accurate under adaptive sampling.
    usage.writeDataPoint({
      indexes: [(e.workspaceId || "-").slice(0, 96)],
      blobs: [e.event, e.surface, e.outcome, e.reason ?? "", e.agentId ?? ""],
      doubles: [1, e.ms ?? 0, e.status ?? 0, e.count ?? 0],
    });
  } catch {
    // Metrics must never break a request.
  }
}

/** Logs one event as a JSON object and counts it in Analytics Engine when USAGE is bound. */
export function record(env: TelemetryEnv | undefined, e: Event): void {
  const out = line(e);
  if (e.outcome === "error") console.error(out);
  else if (warnOutcomes.has(e.outcome)) console.warn(out);
  else console.log(out);
  write(env, e);
}

/**
 * Logs a failure through console.error, so Workers Issues picks it up. Only the error's name is
 * kept: messages and stacks from D1 or fetch can echo SQL text or URLs.
 */
export function recordError(env: TelemetryEnv | undefined, e: Omit<Event, "outcome">, err: unknown): void {
  const event: Event = { ...e, outcome: "error" };
  console.error(line(event, err instanceof Error ? err.name : "unknown"));
  write(env, event);
}

/** Milliseconds since `start`, for the `ms` field. */
export const since = (start: number) => Date.now() - start;
