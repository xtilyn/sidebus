#!/usr/bin/env node
// Block until a channel has a message after the cursor, print it, then exit.
// Run it as a background command in Claude Code: the session wakes when the command exits.
//
//   SIDEBUS_URL=https://your-worker.example SIDEBUS_TOKEN=bus_... \
//     node scripts/bus-watch.mjs <project> <channel> [--cursor N|latest] [--cursor-file PATH] [--timeout SECONDS]
//
// Exit codes: 0 messages printed, 2 timed out with no messages, 1 usage or server error.
// When rate limited (429) it waits for the server's Retry-After and tries again.
// With --cursor-file the cursor is read from the file (if present) and the new cursor is written back,
// so repeated runs never miss or repeat a message. Requires Node.js 18 or later.

import { readFile, writeFile } from "node:fs/promises";

const usage = "usage: bus-watch.mjs <project> <channel> [--cursor N|latest] [--cursor-file PATH] [--timeout SECONDS]";

function fail(message, code = 1) {
  console.error(`bus-watch: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const positional = [];
  const options = { cursor: undefined, cursorFile: undefined, timeout: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => argv[++i] ?? fail(`${arg} needs a value\n${usage}`);
    if (arg === "--cursor") options.cursor = value();
    else if (arg === "--cursor-file") options.cursorFile = value();
    else if (arg === "--timeout") options.timeout = Number(value());
    else if (arg === "-h" || arg === "--help") { console.log(usage); process.exit(0); }
    else if (arg.startsWith("--")) fail(`unknown option ${arg}\n${usage}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) fail(usage);
  if (!Number.isFinite(options.timeout) || options.timeout < 0) fail("--timeout must be a number of seconds");
  return { project: positional[0], channel: positional[1], ...options };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The server's longest ?wait=.
const maxWaitSeconds = 25;

class RateLimited extends Error {
  constructor(seconds) {
    super(`rate limited; retrying in ${seconds}s`);
    this.seconds = seconds;
  }
}

const args = parseArgs(process.argv.slice(2));
const base = process.env.SIDEBUS_URL ?? fail("set SIDEBUS_URL to the server origin");
const token = process.env.SIDEBUS_TOKEN ?? fail("set SIDEBUS_TOKEN to an agent token (bus_token_create)");
const endpoint = new URL(
  `/v1/channels/${encodeURIComponent(args.project)}/${encodeURIComponent(args.channel)}/messages`,
  base,
);
const headers = { Authorization: `Bearer ${token}`, "User-Agent": "sidebus-bus-watch" };

async function get(cursor, wait) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ cursor: String(cursor), wait: String(wait) }).toString();
  const response = await fetch(url, { headers, signal: AbortSignal.timeout((wait + 30) * 1000) });
  if (response.status === 401 || response.status === 403 || response.status === 400 || response.status === 404) {
    fail(`${response.status} ${await response.text()}`);
  }
  if (response.status === 429) {
    await response.body?.cancel();
    const seconds = Number(response.headers.get("Retry-After"));
    throw new RateLimited(Number.isFinite(seconds) && seconds > 0 ? seconds : 60);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

let cursor = args.cursor;
if (cursor === undefined && args.cursorFile) {
  cursor = await readFile(args.cursorFile, "utf8").then((text) => text.trim(), () => undefined);
}
cursor ??= "latest";
if (cursor !== "latest" && !/^\d+$/.test(cursor)) fail("cursor must be a non-negative integer or latest");

const deadline = args.timeout > 0 ? Date.now() + args.timeout * 1000 : Infinity;
let failures = 0;
while (true) {
  const remaining = Math.ceil((deadline - Date.now()) / 1000);
  if (remaining <= 0) {
    console.log(JSON.stringify({ project: args.project, channel: args.channel, cursor: Number(cursor), messages: [] }));
    process.exit(2);
  }
  try {
    if (cursor === "latest") {
      cursor = String((await get("latest", 0)).cursor);
      // Save the starting point so a later run picks up anything posted after a timeout.
      if (args.cursorFile) await writeFile(args.cursorFile, `${cursor}\n`);
    }
    const page = await get(cursor, Math.min(maxWaitSeconds, remaining));
    failures = 0;
    if (page.messages.length > 0) {
      if (args.cursorFile) await writeFile(args.cursorFile, `${page.cursor}\n`);
      console.log(JSON.stringify({ project: args.project, channel: args.channel, ...page }));
      process.exit(0);
    }
  } catch (error) {
    if (error instanceof RateLimited) {
      // Not a failure: the server said when to come back. Never sleep past the --timeout deadline.
      console.error(`bus-watch: ${error.message}`);
      await sleep(Math.min(error.seconds * 1000, Math.max(0, deadline - Date.now())));
      continue;
    }
    failures++;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
    console.error(`bus-watch: ${error.message}; retrying in ${delay / 1000}s`);
    await sleep(delay);
  }
}
