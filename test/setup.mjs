// Tests for scripts/setup.mjs, run with `npm run test:setup`. Wrangler, GitHub, Cloudflare's API and
// the deployed server are stand-ins, so nothing here touches a real account.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { stripJsonc } from "../scripts/production-config.mjs";
import { checkAddress, databaseName, kvTitle, pickLimiterIds, setup, SetupError } from "../scripts/setup.mjs";

const template = join(import.meta.dirname, "../wrangler.jsonc");
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const accountId = "0123456789abcdef0123456789abcdef";
const url = "https://sidebus.tester.workers.dev";

function project() {
  const root = mkdtempSync(join(tmpdir(), "setup-test-"));
  temps.push(root);
  copyFileSync(template, join(root, "wrangler.jsonc"));
  return root;
}

/** A stand-in for wrangler that keeps an account's state and records every call. */
function fakeWrangler({ loggedIn = true, accounts = [{ id: accountId, name: "Test account" }], d1 = [], kv = [] } = {}) {
  const state = { loggedIn, accounts, d1, kv, worker: null, calls: [], uploads: [], sql: [], failDeploy: false };
  state.wrangler = async (args, { inherit = false, env = {} } = {}) => {
    state.calls.push({ args, inherit, env });
    const [command, sub] = args;
    const ok = (stdout = "") => ({ code: 0, stdout });
    if (command === "whoami") return state.loggedIn ? ok(JSON.stringify({ loggedIn: true, accounts: state.accounts })) : { code: 1, stdout: "" };
    if (command === "login") { state.loggedIn = true; return ok(); }
    if (command === "auth") return ok(JSON.stringify({ type: "oauth", token: "cloudflare-oauth-token" }));
    if (command === "d1" && sub === "list") return ok(JSON.stringify(state.d1));
    if (command === "d1" && sub === "create") {
      const uuid = "11111111-2222-3333-4444-555555555555";
      state.d1.push({ uuid, name: args[2] });
      return ok(`Created ${args[2]}\n{\n  "d1_databases": [{ "binding": "DB", "database_name": "${args[2]}", "database_id": "${uuid}" }]\n}`);
    }
    if (command === "kv" && sub === "namespace" && args[2] === "list") return ok(JSON.stringify(state.kv));
    if (command === "kv" && sub === "namespace" && args[2] === "create") {
      const id = "abcdefabcdefabcdefabcdefabcdef12";
      state.kv.push({ id, title: args[3] });
      return ok(`Success!\n{\n  "kv_namespaces": [{ "binding": "${args[3]}", "id": "${id}" }]\n}`);
    }
    if (command === "secret" && sub === "list") {
      return state.worker ? ok(JSON.stringify(Object.keys(state.worker.secrets).map((name) => ({ name, type: "secret_text" })))) : { code: 1, stdout: "" };
    }
    if (command === "d1" && sub === "migrations") return ok();
    if (command === "deploy") {
      if (state.failDeploy) return { code: 1, stdout: "" };
      const index = args.indexOf("--secrets-file");
      const upload = { config: args[args.indexOf("-c") + 1], secrets: null, file: null };
      if (index >= 0) {
        upload.file = args[index + 1];
        upload.secrets = JSON.parse(readFileSync(upload.file, "utf8"));
      }
      state.uploads.push(upload);
      state.worker = { secrets: { ...state.worker?.secrets, ...upload.secrets } };
      return ok();
    }
    if (command === "d1" && sub === "execute") { state.sql.push(args[args.indexOf("--command") + 1]); return ok(); }
    throw new Error(`unexpected wrangler call: ${args.join(" ")}`);
  };
  return state;
}

/** GitHub, Cloudflare's API and the freshly deployed server. */
function fakeFetch({ subdomain = "tester", serverUp = true } = {}) {
  const requests = [];
  const fetch = async (input, init = {}) => {
    const target = new URL(String(input));
    requests.push({ url: target.href, headers: init.headers ?? {} });
    const json = (status, value, headers = {}) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
    if (target.hostname === "api.cloudflare.com") {
      return subdomain ? json(200, { success: true, result: { subdomain } }) : json(404, { success: false, errors: [{ code: 10007 }] });
    }
    if (target.hostname === "api.github.com") {
      return target.pathname === "/users/octo" ? json(200, { id: 583231, login: "octo" }) : json(404, { message: "Not Found" });
    }
    if (!serverUp) return new Response("not yet", { status: 404 });
    const origin = target.origin;
    if (target.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token` });
    }
    if (target.pathname === "/mcp") {
      return json(401, { error: "invalid_token" }, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` });
    }
    if (target.pathname === "/.well-known/oauth-protected-resource/mcp") return json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (target.pathname === "/v1/whoami") return json(401, { error: "unauthorized" });
    return json(404, {});
  };
  return { fetch, requests };
}

/** Answers the questions in order; fails the test instead of hanging when it runs out. */
function fakeIo(answers) {
  const io = { said: [], asked: [] };
  io.say = (text) => io.said.push(text);
  io.ask = async (question, { hidden = false } = {}) => {
    io.asked.push({ question, hidden });
    if (!answers.length) throw new Error(`no answer left for: ${question}`);
    return answers.shift();
  };
  return io;
}

const readConfig = (root) => JSON.parse(stripJsonc(readFileSync(join(root, "wrangler.production.jsonc"), "utf8")));
const clientSecret = "github-client-secret-value-0123456789";
const firstRunAnswers = () => ["", "", "Iv1.abcdef1234567890", clientSecret, "octo"];

test("a first run signs in, creates everything, deploys with the secrets and approves the owner", async () => {
  const root = project();
  const cf = fakeWrangler({ loggedIn: false });
  const { fetch, requests } = fakeFetch();
  const io = fakeIo(firstRunAnswers());
  const opened = [];

  const result = await setup({ root, wrangler: cf.wrangler, io, fetch, env: {}, openBrowser: (link) => opened.push(link), wait: async () => {} });

  assert.equal(result.publicUrl, url);
  assert.ok(cf.calls.some((call) => call.args[0] === "login" && call.inherit), "signs in through wrangler");
  // Every command after choosing the account is pinned to it.
  for (const call of cf.calls.filter((entry) => !["whoami", "login"].includes(entry.args[0]))) {
    assert.equal(call.env.CLOUDFLARE_ACCOUNT_ID, accountId, `${call.args.join(" ")} names the account`);
  }

  const config = readConfig(root);
  assert.equal(config.account_id, accountId);
  assert.equal(config.vars.MCP_RESOURCE, `${url}/mcp`);
  assert.equal(config.vars.SIGNUP_MODE, "invite");
  assert.deepEqual(cf.d1.map((db) => db.name), [databaseName]);
  assert.equal(config.d1_databases[0].database_id, cf.d1[0].uuid);
  assert.deepEqual(cf.kv.map((ns) => ns.title), [kvTitle]);
  assert.equal(config.kv_namespaces[0].id, cf.kv[0].id);
  const limiterIds = config.ratelimits.map((limiter) => Number(limiter.namespace_id));
  assert.deepEqual(limiterIds, limiterIds.map((_, index) => limiterIds[0] + index));
  assert.ok(limiterIds[0] >= 100_000, "not the template's 1001-1005");

  // The OAuth app's values are spelled out, and the secret is asked for without echo.
  const said = io.said.join("\n");
  assert.match(said, new RegExp(`Homepage URL: +${url}\\n`));
  assert.match(said, new RegExp(`Authorization callback URL: +${url}/callback\\n`));
  assert.deepEqual(opened, ["https://github.com/settings/applications/new"]);
  assert.equal(io.asked.find((entry) => entry.question.startsWith("Client secret")).hidden, true);

  // Migrations run before the deploy, which carries all three secrets in a file it then deletes.
  const order = cf.calls.map((call) => call.args.slice(0, 2).join(" "));
  assert.ok(order.indexOf("d1 migrations") < order.indexOf("deploy -c"));
  assert.equal(cf.uploads.length, 1);
  const [upload] = cf.uploads;
  assert.equal(upload.config, join(root, "wrangler.production.jsonc"));
  assert.equal(upload.secrets.GITHUB_CLIENT_ID, "Iv1.abcdef1234567890");
  assert.equal(upload.secrets.GITHUB_CLIENT_SECRET, clientSecret);
  assert.match(upload.secrets.SESSION_SIGNING_KEY, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(upload.file), false, "the secrets file is deleted");
  // No secret on a command line or on screen.
  const everything = JSON.stringify(cf.calls.map((call) => call.args)) + said;
  for (const value of Object.values(upload.secrets).slice(1)) assert.ok(!everything.includes(value));

  // The owner is approved by GitHub user ID, and the server was checked.
  assert.equal(cf.sql.length, 1);
  assert.match(cf.sql[0], /INSERT INTO signup_requests .*VALUES \('583231', 'octo',/);
  assert.match(said, /Approved octo\./);
  assert.match(said, /The server answers\./);
  assert.ok(requests.some((request) => request.url === `${url}/mcp`));
  assert.match(said, new RegExp(`claude plugin install sidebus@sidebus --config server_url=${url}\\n`));
  assert.match(said, new RegExp(`custom connector with ${url}/mcp`));
});

test("running it again reuses what it made, keeps the secrets and the chosen policy", async () => {
  const root = project();
  const cf = fakeWrangler();
  await setup({ root, wrangler: cf.wrangler, io: fakeIo(firstRunAnswers()), fetch: fakeFetch().fetch, env: {}, wait: async () => {} });
  const first = readConfig(root);
  // An operator later opened a waitlist by hand, on a deployment made before a rename of the template.
  first.vars.SIGNUP_MODE = "waitlist";
  first.name = "old-name";
  first.d1_databases[0].database_name = "old-name-control";
  first.analytics_engine_datasets[0].dataset = "old_name_usage";
  first.vars.MCP_RESOURCE = "https://old-name.tester.workers.dev/mcp";
  writeFileSync(join(root, "wrangler.production.jsonc"), JSON.stringify(first));
  cf.calls.length = 0;

  const io = fakeIo(["", "", ""]); // the account, keep the secrets, skip approval
  await setup({ root, wrangler: cf.wrangler, io, fetch: fakeFetch({ subdomain: "elsewhere" }).fetch, env: {}, wait: async () => {} });

  const second = readConfig(root);
  assert.equal(second.vars.MCP_RESOURCE, first.vars.MCP_RESOURCE, "the address does not move");
  assert.equal(second.vars.SIGNUP_MODE, "waitlist");
  assert.equal(second.name, "old-name", "the Worker keeps its name");
  assert.equal(second.d1_databases[0].database_name, "old-name-control");
  assert.equal(second.analytics_engine_datasets[0].dataset, "old_name_usage");
  assert.deepEqual(second.ratelimits, first.ratelimits);
  assert.equal(second.d1_databases[0].database_id, first.d1_databases[0].database_id);
  const lookups = cf.calls.filter((call) => ["d1", "kv"].includes(call.args[0]) && (call.args.includes("create") || call.args.includes("list")));
  assert.deepEqual(lookups, [], "nothing is looked up or created again");
  assert.equal(cf.uploads.length, 2);
  assert.equal(cf.uploads[1].secrets, null, "the deploy keeps the existing secrets");
  assert.equal(cf.sql.length, 1, "approval was skipped");
  assert.match(io.said.join("\n"), /Kept\./);
});

test("existing resources are found by name, and a custom domain can be typed", async () => {
  const root = project();
  const cf = fakeWrangler({
    d1: [{ uuid: "99999999-8888-7777-6666-555555555555", name: databaseName }],
    kv: [{ id: "fedcbafedcbafedcbafedcbafedcba98", title: kvTitle }],
  });
  const io = fakeIo(["y", "http://bus.example.com", "bus.example.com", "Iv1.abcdef1234567890", clientSecret, "nobody-here", "octo"]);
  await setup({ root, wrangler: cf.wrangler, io, fetch: fakeFetch().fetch, env: { SIGNUP_MODE: "waitlist" }, wait: async () => {} });

  const config = readConfig(root);
  assert.equal(config.d1_databases[0].database_id, "99999999-8888-7777-6666-555555555555");
  assert.equal(config.kv_namespaces[0].id, "fedcbafedcbafedcbafedcbafedcba98");
  assert.ok(!cf.calls.some((call) => call.args[2] === "create" || (call.args[0] === "d1" && call.args[1] === "create")));
  assert.equal(config.vars.MCP_RESOURCE, "https://bus.example.com/mcp");
  assert.deepEqual(config.routes, [{ pattern: "bus.example.com", custom_domain: true }]);
  assert.equal(config.vars.SIGNUP_MODE, "waitlist", "the environment sets policy");
  const said = io.said.join("\n");
  assert.match(said, /the address must use https\./);
  assert.match(said, /GitHub has no user nobody-here\./);
});

test("with several accounts it asks which, and CLOUDFLARE_ACCOUNT_ID must be one of them", async () => {
  const accounts = [{ id: "a".repeat(32), name: "Personal" }, { id: "b".repeat(32), name: "Work" }];
  const cf = fakeWrangler({ accounts });
  const io = fakeIo(["3", "2", "", "Iv1.abcdef1234567890", clientSecret, ""]);
  const root = project();
  await setup({ root, wrangler: cf.wrangler, io, fetch: fakeFetch().fetch, env: {}, wait: async () => {} });
  assert.equal(readConfig(root).account_id, "b".repeat(32));
  assert.match(io.said.join("\n"), /Type one of the numbers above\./);

  await assert.rejects(
    setup({ root: project(), wrangler: fakeWrangler({ accounts }).wrangler, io: fakeIo([]), fetch: fakeFetch().fetch, env: { CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) } }),
    (error) => error instanceof SetupError && /not one of this login's accounts/.test(error.message),
  );
});

test("a config for another account is only replaced when the user agrees", async () => {
  const root = project();
  await setup({ root, wrangler: fakeWrangler().wrangler, io: fakeIo(firstRunAnswers()), fetch: fakeFetch().fetch, env: {}, wait: async () => {} });
  const before = readFileSync(join(root, "wrangler.production.jsonc"), "utf8");
  const other = fakeWrangler({ accounts: [{ id: "d".repeat(32), name: "Other" }] });
  await assert.rejects(
    setup({ root, wrangler: other.wrangler, io: fakeIo(["", ""]), fetch: fakeFetch().fetch, env: {} }),
    (error) => error instanceof SetupError && /unchanged/.test(error.message),
  );
  assert.equal(readFileSync(join(root, "wrangler.production.jsonc"), "utf8"), before);
});

test("a failed deploy stops setup and still deletes the secrets file", async () => {
  const root = project();
  const cf = fakeWrangler();
  cf.failDeploy = true;
  const calls = [];
  const wrangler = async (args, options) => {
    if (args[0] === "deploy") calls.push(args[args.indexOf("--secrets-file") + 1]);
    return cf.wrangler(args, options);
  };
  await assert.rejects(
    setup({ root, wrangler, io: fakeIo(firstRunAnswers()), fetch: fakeFetch().fetch, env: {} }),
    (error) => error instanceof SetupError && /deploy failed/.test(error.message),
  );
  assert.equal(calls.length, 1);
  assert.equal(existsSync(calls[0]), false);
  assert.equal(cf.sql.length, 0, "nobody is approved on a server that did not deploy");
});

test("without a workers.dev subdomain it asks for a domain, and a slow server is reported, not fatal", async () => {
  const root = project();
  const io = fakeIo(["", "", "https://bus.example.com", "Iv1.abcdef1234567890", clientSecret, ""]);
  const waits = [];
  await setup({ root, wrangler: fakeWrangler().wrangler, io, fetch: fakeFetch({ subdomain: null, serverUp: false }).fetch, env: {}, wait: async (ms) => waits.push(ms) });
  const said = io.said.join("\n");
  assert.match(said, /no workers\.dev subdomain yet/);
  assert.equal(readConfig(root).vars.MCP_RESOURCE, "https://bus.example.com/mcp");
  assert.match(said, /The check did not pass yet/);
  assert.equal(waits.length, 5);
});

test("addresses and rate-limiter IDs", () => {
  assert.deepEqual(checkAddress("bus.example.com"), { origin: "https://bus.example.com" });
  assert.deepEqual(checkAddress("https://Bus.Example.com/"), { origin: "https://bus.example.com" });
  assert.match(checkAddress("http://bus.example.com").problem, /https/);
  assert.match(checkAddress("https://bus.example.com/mcp").problem, /just the address/);
  assert.match(checkAddress("https://bus.example.com:8443").problem, /just the address/);
  assert.match(checkAddress("https://").problem, /not a web address/);
  assert.deepEqual(pickLimiterIds(() => 424242), { RL_IP: "424242", RL_AUTH_IP: "424243", RL_AGENT: "424244", RL_POST: "424245", RL_WAIT: "424246" });
});
