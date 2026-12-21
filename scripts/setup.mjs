#!/usr/bin/env node
// Set up your own sidebus server on your Cloudflare account, one question at a time:
//
//   npm run setup
//
// It signs in to Cloudflare (in the browser, through wrangler), creates the D1 database and KV
// namespace, picks rate-limiter IDs, writes wrangler.production.jsonc, asks for the GitHub OAuth
// app's values, generates the session signing key, applies the migrations, deploys, approves your
// GitHub account and checks the result. Run it again to upgrade: it reuses what it made last time.
//
// Secrets never go on a command line or into the repository. The GitHub client secret and the
// session key reach wrangler through a temporary file that only you can read, deleted right after.
// Environment variables override the defaults: CLOUDFLARE_ACCOUNT_ID picks the account, and any
// var production-config.mjs reads (SIGNUP_MODE, USAGE_DATASET=none, ...) passes through.

import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildProductionConfig, ConfigError, renderProductionConfig, stripJsonc } from "./production-config.mjs";
import { smoke } from "./smoke.mjs";

export const databaseName = "sidebus-control";
export const kvTitle = "sidebus-oauth";
const configFile = "wrangler.production.jsonc";
const limiters = ["RL_IP", "RL_AUTH_IP", "RL_AGENT", "RL_POST", "RL_WAIT"];
const secretNames = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "SESSION_SIGNING_KEY"];

export class SetupError extends Error {}

const uuidIn = (text) => text.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i)?.[0];
const kvIdIn = (text) => text.match(/\b[0-9a-f]{32}\b/i)?.[0];

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new SetupError(`wrangler did not return JSON for ${what}`);
  }
}

/** Check an address the user typed: an https origin, or null with the reason in `problem`. */
export function checkAddress(text) {
  let url;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return { problem: "that is not a web address" };
  }
  if (url.protocol !== "https:") return { problem: "the address must use https" };
  if (url.pathname !== "/" || url.search || url.hash || url.port) return { problem: "give just the address, such as https://bus.example.com" };
  return { origin: url.origin };
}

/** Five rate-limiter namespace IDs in a row, from a random start so two deployments rarely share one. */
export function pickLimiterIds(random = randomInt) {
  const base = random(100_000, 900_000);
  return Object.fromEntries(limiters.map((name, index) => [name, String(base + index)]));
}

/**
 * Run the setup. Everything that touches the outside world is passed in, so tests can replace it:
 * `wrangler(args, { inherit, env })` resolves to { code, stdout }; `io.ask(question, { hidden })`
 * resolves to the answer and `io.say(text)` prints; `fetch` is used for GitHub and Cloudflare's API.
 */
export async function setup({ root, wrangler, io, fetch = globalThis.fetch, env = process.env, openBrowser = () => {}, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const { ask, say } = io;
  const confirm = async (question, yes = true) => {
    const answer = (await ask(`${question} ${yes ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    return answer ? answer.startsWith("y") : yes;
  };
  const templateText = readFileSync(join(root, "wrangler.jsonc"), "utf8");
  const template = JSON.parse(stripJsonc(templateText));
  const configPath = join(root, configFile);
  const config = ["-c", configPath];

  // 1. Cloudflare account. wrangler keeps the login; this script never sees a password.
  say("\n1/7  Cloudflare account");
  const whoami = async () => {
    const result = await wrangler(["whoami", "--json"]);
    if (result.code !== 0) return null;
    const who = parseJson(result.stdout, "whoami");
    return who.loggedIn ? who : null;
  };
  let who = await whoami();
  if (!who) {
    say("Sign in to Cloudflare in the browser window that opens.");
    await wrangler(["login"], { inherit: true });
    who = await whoami();
    if (!who) throw new SetupError("not signed in to Cloudflare. Run npm run setup again to retry.");
  }
  const accounts = who.accounts ?? [];
  if (!accounts.length) throw new SetupError("this Cloudflare login has no accounts");
  let account;
  if (env.CLOUDFLARE_ACCOUNT_ID) {
    account = accounts.find((entry) => entry.id === env.CLOUDFLARE_ACCOUNT_ID);
    if (!account) throw new SetupError("CLOUDFLARE_ACCOUNT_ID is not one of this login's accounts");
  } else if (accounts.length === 1) {
    account = accounts[0];
    if (!(await confirm(`Use the Cloudflare account "${account.name}"?`))) {
      throw new SetupError("stopped. Run npx wrangler login with the account you want, then npm run setup again.");
    }
  } else {
    accounts.forEach((entry, index) => say(`  ${index + 1}. ${entry.name}`));
    for (;;) {
      const pick = Number((await ask("Which account? Type its number: ")).trim());
      account = accounts[pick - 1];
      if (Number.isInteger(pick) && account) break;
      say("Type one of the numbers above.");
    }
  }
  // Every later wrangler command acts on this account, whatever else the login can reach.
  const run = (args, options = {}) => wrangler(args, { ...options, env: { CLOUDFLARE_ACCOUNT_ID: account.id } });

  // What an earlier run made for this account, so running setup again upgrades in place.
  let previous = null;
  if (existsSync(configPath)) {
    const existing = JSON.parse(stripJsonc(readFileSync(configPath, "utf8")));
    if (existing.account_id === account.id) previous = existing;
    else if (!(await confirm(`${configFile} is for another Cloudflare account. Replace it?`, false))) {
      throw new SetupError(`stopped, ${configFile} unchanged`);
    }
  }

  // 2. Address. It is fixed once people sign in: the GitHub callback and every connector use it.
  say("\n2/7  Address");
  let publicUrl = previous ? new URL(previous.vars.MCP_RESOURCE).origin : null;
  if (publicUrl) {
    say(`${publicUrl} (from ${configFile})`);
  } else {
    const subdomain = await workersSubdomain(run, account.id, fetch);
    const suggestion = subdomain ? `https://${template.name}.${subdomain}` : null;
    if (suggestion) say(`Press Enter to use ${suggestion}, or type a domain on this Cloudflare account, such as https://bus.example.com.`);
    else say("Your account has no workers.dev subdomain yet. Pick one under Workers & Pages in the Cloudflare dashboard and run setup again, or type a domain on this account, such as https://bus.example.com.");
    for (;;) {
      const answer = (await ask("Address: ")).trim() || suggestion;
      if (!answer) continue;
      const { origin, problem } = checkAddress(answer);
      if (origin) { publicUrl = origin; break; }
      say(`${problem}.`);
    }
  }

  // 3. Database and storage, found by name if an earlier run made them.
  say("\n3/7  Database and storage");
  let databaseId = previous?.d1_databases?.[0]?.database_id;
  if (!databaseId) {
    const list = await run(["d1", "list", "--json"]);
    if (list.code !== 0) throw new SetupError("could not list D1 databases");
    databaseId = parseJson(list.stdout, "d1 list").find((db) => db.name === databaseName)?.uuid;
    if (!databaseId) {
      const created = await run(["d1", "create", databaseName]);
      databaseId = created.code === 0 ? uuidIn(created.stdout) : null;
      if (!databaseId) throw new SetupError(`could not create the D1 database ${databaseName}`);
    }
  }
  say(`D1 database ${previous?.d1_databases?.[0]?.database_name ?? databaseName}: ready`);
  let kvId = previous?.kv_namespaces?.[0]?.id;
  if (!kvId) {
    const list = await run(["kv", "namespace", "list"]);
    if (list.code !== 0) throw new SetupError("could not list KV namespaces");
    kvId = parseJson(list.stdout, "kv namespace list").find((ns) => ns.title === kvTitle)?.id;
    if (!kvId) {
      const created = await run(["kv", "namespace", "create", kvTitle]);
      kvId = created.code === 0 ? kvIdIn(created.stdout) : null;
      if (!kvId) throw new SetupError(`could not create the KV namespace ${kvTitle}`);
    }
  }
  say(`KV namespace ${kvTitle}: ready`);

  // 4. The production config, through the same checks as a manual deploy.
  say(`\n4/7  ${configFile}`);
  const earlier = Object.fromEntries((previous?.ratelimits ?? []).map((limiter) => [limiter.name, String(limiter.namespace_id)]));
  const ids = limiters.every((name) => earlier[name]) ? earlier : pickLimiterIds();
  const settings = {
    CLOUDFLARE_ACCOUNT_ID: account.id, D1_DATABASE_ID: databaseId, KV_NAMESPACE_ID: kvId, PUBLIC_URL: publicUrl,
    ...Object.fromEntries(limiters.map((name) => [`${name}_NAMESPACE_ID`, ids[name]])),
  };
  // Keep the policy an earlier run or a manual edit chose, unless the environment says otherwise.
  for (const [name, value] of Object.entries(previous?.vars ?? {})) if (name !== "MCP_RESOURCE") settings[name] = value;
  // An earlier deployment keeps its names, even where the template's defaults have changed since.
  if (previous?.name) settings.WORKER_NAME = previous.name;
  const previousDatabase = previous?.d1_databases?.[0]?.database_name;
  if (previousDatabase) settings.D1_DATABASE_NAME = previousDatabase;
  const previousDataset = previous?.analytics_engine_datasets?.[0]?.dataset;
  if (previousDataset) settings.USAGE_DATASET = previousDataset;
  if (previous && !previous.analytics_engine_datasets) settings.USAGE_DATASET = "none";
  for (const name of Object.keys(template.vars ?? {})) if (env[name] !== undefined && name !== "MCP_RESOURCE") settings[name] = env[name];
  if (env.USAGE_DATASET !== undefined) settings.USAGE_DATASET = env.USAGE_DATASET;
  let production;
  try {
    production = buildProductionConfig(templateText, settings);
  } catch (error) {
    if (error instanceof ConfigError) throw new SetupError(error.message);
    throw error;
  }
  writeFileSync(configPath, renderProductionConfig(production));
  say(`Wrote ${configFile} (git ignores it). Sign-up: ${production.vars.SIGNUP_MODE}.`);

  // 5. GitHub sign-in and the session key.
  say("\n5/7  GitHub sign-in");
  const listed = await run(["secret", "list", "--format", "json", ...config]);
  const workerExists = listed.code === 0;
  const present = workerExists ? parseJson(listed.stdout, "secret list").map((secret) => secret.name) : [];
  let secrets = null;
  if (secretNames.every((name) => present.includes(name)) && await confirm("Keep the GitHub OAuth app and session key the server already has?")) {
    say("Kept.");
  } else {
    const newApp = "https://github.com/settings/applications/new";
    say([
      "People sign in with GitHub, so the server needs a GitHub OAuth app (an OAuth app, not a GitHub App).",
      `Create one at ${newApp} with:`,
      "  Application name:            sidebus (or anything)",
      `  Homepage URL:                ${publicUrl}`,
      `  Authorization callback URL:  ${publicUrl}/callback`,
      "Then click Generate a new client secret, and copy both values here.",
    ].join("\n"));
    openBrowser(newApp);
    let clientId = "";
    while (!/^[\w.-]{8,}$/.test(clientId)) clientId = (await ask("Client ID: ")).trim();
    let clientSecret = "";
    while (clientSecret.length < 16) clientSecret = (await ask("Client secret (hidden): ", { hidden: true })).trim();
    // Signs MCP session IDs. 32 random bytes as hex, the 64 characters the server requires.
    secrets = { GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret, SESSION_SIGNING_KEY: randomBytes(32).toString("hex") };
    say("Generated a session signing key.");
  }

  // 6. Migrations, then the deploy. Both print wrangler's own progress.
  say("\n6/7  Deploy");
  if ((await run(["d1", "migrations", "apply", "CONTROL", "--remote", ...config], { inherit: true })).code !== 0) {
    throw new SetupError("applying the database migrations failed (see above)");
  }
  const deployArgs = ["deploy", ...config];
  let secretDir = null;
  try {
    if (secrets) {
      secretDir = mkdtempSync(join(tmpdir(), "sidebus-setup-"));
      const secretFile = join(secretDir, "secrets.json");
      writeFileSync(secretFile, JSON.stringify(secrets), { mode: 0o600 });
      chmodSync(secretFile, 0o600);
      deployArgs.push("--secrets-file", secretFile);
    }
    if ((await run(deployArgs, { inherit: true })).code !== 0) {
      throw new SetupError("the deploy failed (see above). If it says Analytics Engine is not enabled, run USAGE_DATASET=none npm run setup");
    }
  } finally {
    if (secretDir) rmSync(secretDir, { recursive: true, force: true });
  }

  // 7. Approve the owner. Sign-up is invite only, so nobody else gets in.
  say("\n7/7  Let yourself in");
  say("Only GitHub accounts you approve can sign in.");
  for (;;) {
    const login = (await ask("Your GitHub username (Enter to skip): ")).trim().replace(/^@/, "");
    if (!login) { say("Skipped. docs/deploy.md shows how to approve an account later."); break; }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) { say("That is not a GitHub username."); continue; }
    const user = await githubUser(fetch, login);
    if (!user) { say(`GitHub has no user ${login}.`); continue; }
    const sql = "INSERT INTO signup_requests (user_id, github_login, requested_at, approved_at) "
      + `VALUES ('${user.id}', '${user.login}', unixepoch()*1000, unixepoch()*1000) `
      + "ON CONFLICT (user_id) DO UPDATE SET approved_at = excluded.approved_at";
    if ((await run(["d1", "execute", "CONTROL", "--remote", ...config, "--command", sql])).code !== 0) {
      throw new SetupError("approving the account failed. docs/deploy.md shows the command to run by hand.");
    }
    say(`Approved ${user.login}.`);
    break;
  }

  // A new workers.dev address can take a few seconds to answer.
  say("\nChecking the server...");
  let problem = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await smoke({ base: publicUrl, fetch });
      problem = null;
      break;
    } catch (error) {
      problem = error.message;
      if (attempt < 6) await wait(5_000);
    }
  }
  say(problem ? `The check did not pass yet: ${problem}. Try npm run smoke with PUBLIC_URL=${publicUrl} in a minute.` : "The server answers.");

  say([
    "",
    `Your bus is at ${publicUrl}`,
    "",
    "Connect Claude Code (on each computer):",
    "  claude plugin marketplace add xtilyn/sidebus",
    `  claude plugin install sidebus@sidebus --config server_url=${publicUrl}`,
    "  then run /mcp in Claude Code, sign in to bus, and run /sidebus:setup",
    "",
    `Connect Claude on the web or your phone: add a custom connector with ${publicUrl}/mcp`,
    `Watch and post from a browser: ${publicUrl}/`,
    "",
    "To upgrade later: git pull, npm ci, npm run setup.",
  ].join("\n"));
  return { publicUrl };
}

/** The account's workers.dev subdomain (such as "you.workers.dev"), or null if there is none or it can't be read. */
async function workersSubdomain(run, accountId, fetch) {
  try {
    const result = await run(["auth", "token", "--json"]);
    if (result.code !== 0) return null;
    const { type, token } = JSON.parse(result.stdout);
    if (!token || !["oauth", "api_token"].includes(type)) return null;
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/subdomain`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    const subdomain = (await response.json())?.result?.subdomain;
    return response.ok && subdomain ? `${subdomain}.workers.dev` : null;
  } catch {
    return null;
  }
}

async function githubUser(fetch, login) {
  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "sidebus-setup" },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new SetupError(`GitHub answered ${response.status} when looking up ${login}`);
  const user = await response.json();
  if (!Number.isSafeInteger(user.id) || typeof user.login !== "string" || !/^[A-Za-z0-9-]+$/.test(user.login)) return null;
  return { id: user.id, login: user.login };
}

/** Run the project's own wrangler, so `npm ci` is all it needs. */
function realWrangler(root) {
  const bin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  return (args, { inherit = false, env = {} } = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.resume();
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
  });
}

/** Questions on the terminal. A hidden answer is not echoed. */
function terminal() {
  return {
    say: (text) => console.log(text),
    ask: (question, { hidden = false } = {}) => new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
      if (hidden && process.stdin.isTTY) {
        const write = rl._writeToOutput.bind(rl);
        rl._writeToOutput = (text) => write(text.startsWith(question) ? question : "");
      }
      rl.question(question, (answer) => {
        if (hidden && process.stdin.isTTY) process.stdout.write("\n");
        rl.close();
        resolve(answer);
      });
    }),
  };
}

function openInBrowser(url) {
  const [command, args] = process.platform === "win32" ? ["explorer.exe", [url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try {
    spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The address is printed above, so the user can open it by hand.
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    console.error(`setup: needs Node.js 22.12 or later, and this is ${process.versions.node}`);
    process.exit(1);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  if (!existsSync(join(root, "node_modules", "wrangler"))) {
    console.error("setup: run npm ci first");
    process.exit(1);
  }
  console.log("sidebus setup: your own agent bus on your Cloudflare account.");
  try {
    await setup({ root, wrangler: realWrangler(root), io: terminal(), openBrowser: process.stdout.isTTY ? openInBrowser : () => {} });
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    console.error(`\nsetup: ${error.message}`);
    process.exit(1);
  }
}
