#!/usr/bin/env node
// Query the server's Analytics Engine usage data (the optional USAGE binding) and print a table.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... npm run usage -- summary [--days 7]
//   npm run usage -- workspace <workspaceId> [--days 30]
//   npm run usage -- errors [--hours 24]
//
// The API token needs only "Account Analytics: Read". Keep it in your shell, never in the Worker.
// USAGE_DATASET overrides the dataset name (default sidebus_usage, as in wrangler.jsonc).
// Analytics Engine samples under load, so every count is SUM(_sample_interval * double1).
// Requires Node.js 18 or later and no dependencies.

const usage = "usage: usage.mjs summary [--days N] | workspace <id> [--days N] | errors [--hours N]";

function fail(message) {
  console.error(`usage: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") { console.log(usage); process.exit(0); }
    if (arg === "--days" || arg === "--hours") {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 365 * 24) fail(`${arg} needs a positive whole number`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) fail(`unknown option ${arg}\n${usage}`);
    else positional.push(arg);
  }
  return { command: positional[0] ?? "summary", args: positional.slice(1), ...options };
}

const count = (where) => `SUM(if(${where}, _sample_interval * double1, 0))`;
const event = (name, extra = "") => count(`blob1 = '${name}'${extra}`);

const columns = {
  posts: event("message_posted"),
  waits: event("wait_finished"),
  tool_calls: event("tool_call"),
  api_requests: event("api_request"),
  auth_failures: event("auth_failure"),
  denied: event("access_denied"),
  rate_limited: event("rate_limited"),
  limit_exceeded: event("limit_exceeded"),
  hook_delivered: event("webhook_delivery", " AND blob3 = 'delivered'"),
  hook_retry: event("webhook_delivery", " AND blob3 = 'retry'"),
  hook_dropped: event("webhook_delivery", " AND blob3 = 'dropped'"),
};
const selected = Object.entries(columns).map(([name, sql]) => `${sql} AS ${name}`).join(",\n  ");

function query({ command, args, days, hours }, dataset) {
  if (command === "summary") {
    return `SELECT index1 AS workspace,\n  ${selected}
FROM ${dataset}
WHERE timestamp > NOW() - INTERVAL '${days ?? 7}' DAY
GROUP BY workspace
ORDER BY posts DESC`;
  }
  if (command === "workspace") {
    const [workspace] = args;
    // Workspace IDs are plain keys; anything else is refused rather than quoted into SQL.
    if (!workspace || !/^[A-Za-z0-9_-]{1,96}$/.test(workspace)) fail(`workspace needs a workspace id\n${usage}`);
    return `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,\n  ${selected}
FROM ${dataset}
WHERE index1 = '${workspace}' AND timestamp > NOW() - INTERVAL '${days ?? 30}' DAY
GROUP BY day
ORDER BY day`;
  }
  if (command === "errors") {
    return `SELECT blob1 AS event, blob2 AS surface, blob3 AS outcome, blob4 AS reason, index1 AS workspace,
  SUM(_sample_interval * double1) AS count
FROM ${dataset}
WHERE timestamp > NOW() - INTERVAL '${hours ?? 24}' HOUR
  AND (blob3 IN ('error', 'dropped') OR blob1 IN ('auth_failure', 'rate_limited', 'limit_exceeded', 'unhandled_error'))
GROUP BY event, surface, outcome, reason, workspace
ORDER BY count DESC`;
  }
  return fail(`unknown command ${command}\n${usage}`);
}

function print(rows) {
  if (!rows.length) {
    console.log("No data for this period.");
    return;
  }
  const keys = Object.keys(rows[0]);
  const cell = (value) => (typeof value === "number" ? String(Math.round(value)) : String(value ?? ""));
  const widths = keys.map((key) => Math.max(key.length, ...rows.map((row) => cell(row[key]).length)));
  const line = (values) => values.map((value, i) => value.padEnd(widths[i])).join("  ").trimEnd();
  console.log(line(keys));
  console.log(line(widths.map((width) => "-".repeat(width))));
  for (const row of rows) console.log(line(keys.map((key) => cell(row[key]))));
}

const options = parseArgs(process.argv.slice(2));
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const dataset = process.env.USAGE_DATASET ?? "sidebus_usage";
if (!account || !token) fail("set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
if (!/^[a-f0-9]{32}$/.test(account)) fail("CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account id");
if (!/^[A-Za-z0-9_]+$/.test(dataset)) fail("USAGE_DATASET must be a plain dataset name");

const sql = `${query(options, dataset)}\nFORMAT JSON`;
const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` },
  body: sql,
});
const text = await response.text();
// Error bodies describe the query, never the token, so they are safe to print.
if (!response.ok) fail(`Analytics Engine returned ${response.status}: ${text.slice(0, 500)}`);
print(JSON.parse(text).data ?? []);
