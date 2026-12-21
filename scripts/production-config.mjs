#!/usr/bin/env node
// Build wrangler.production.jsonc from the self-host template (wrangler.jsonc) and environment
// variables, so a deployment's IDs and policy never live in the repository.
// The deploy workflow runs it, and so does the owner before a manual deploy:
//
//   CLOUDFLARE_ACCOUNT_ID=... D1_DATABASE_ID=... KV_NAMESPACE_ID=... PUBLIC_URL=https://bus.example.com \
//   RL_IP_NAMESPACE_ID=... RL_AUTH_IP_NAMESPACE_ID=... RL_AGENT_NAMESPACE_ID=... \
//   RL_POST_NAMESPACE_ID=... RL_WAIT_NAMESPACE_ID=... npm run production-config
//
// Every var in the template's `vars` (except MCP_RESOURCE, which comes from PUBLIC_URL) can be
// overridden by an environment variable of the same name. Hosted defaults: MESSAGE_RETENTION_DAYS=30,
// MAX_RETENTION_DAYS=365. USAGE_DATASET renames the Analytics Engine dataset, or "none" drops it.
// WORKER_NAME and D1_DATABASE_NAME keep an existing deployment's names when they differ from the template's.
//
// It fails, and writes nothing, when a required value is missing, when a template placeholder would
// survive, or when the template has a key it does not know how to fill, so the two can't drift.
// None of its inputs are secrets; Worker secrets stay with `wrangler secret put`.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Top-level keys the generator copies unchanged or fills. A new one must be added here on purpose. */
const knownKeys = new Set([
  "$schema", "name", "main", "compatibility_date", "compatibility_flags", "preview_urls", "rules", "build", "assets", "vars",
  "triggers", "secrets", "durable_objects", "migrations", "d1_databases", "kv_namespaces", "observability",
  "ratelimits", "analytics_engine_datasets",
]);

const hostedDefaults = { MESSAGE_RETENTION_DAYS: "30", MAX_RETENTION_DAYS: "365" };
const signupModes = new Set(["invite", "waitlist", "open"]);
const templateLimiterIds = new Set(["1001", "1002", "1003", "1004", "1005"]);

export class ConfigError extends Error {}

/**
 * Remove // and /* *\/ comments and trailing commas outside strings, so JSON.parse can read JSONC.
 * A string such as "node_modules/x" or "https://..." is left alone.
 */
export function stripJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new ConfigError("unterminated block comment in the template");
      i = end + 2;
    } else if (c === ",") {
      // Drop a trailing comma: the next meaningful character closes the object or array.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text.startsWith("//", j)) { while (j < text.length && text[j] !== "\n") j++; continue; }
        if (text.startsWith("/*", j)) { const end = text.indexOf("*/", j + 2); j = end < 0 ? text.length : end + 2; continue; }
        break;
      }
      if (text[j] !== "}" && text[j] !== "]") out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const isZeros = (value) => typeof value === "string" && /^0+(-0+)*$/.test(value);

/** Build the production config object from the template text and an environment, or throw ConfigError. */
export function buildProductionConfig(templateText, env) {
  const problems = [];
  const need = (name) => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is required`);
    return value;
  };

  let template;
  try {
    template = JSON.parse(stripJsonc(templateText));
  } catch (error) {
    throw new ConfigError(`cannot parse the template: ${error.message}`);
  }
  const config = structuredClone(template);

  const unknown = Object.keys(template).filter((key) => !knownKeys.has(key));
  if (unknown.length) {
    problems.push(`the template has keys the generator does not fill: ${unknown.join(", ")}; teach scripts/production-config.mjs about them`);
  }

  const accountId = need("CLOUDFLARE_ACCOUNT_ID");
  if (accountId && !/^[0-9a-f]{32}$/i.test(accountId)) problems.push("CLOUDFLARE_ACCOUNT_ID must be a 32-character hex account ID");
  config.account_id = accountId;

  const workerName = env.WORKER_NAME?.trim();
  if (workerName) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) problems.push("WORKER_NAME must be lowercase letters, digits and dashes");
    config.name = workerName;
  }

  const d1 = config.d1_databases ?? [];
  if (d1.length !== 1 || d1[0].binding !== "CONTROL") problems.push("the template must have exactly one D1 database, CONTROL");
  else {
    d1[0].database_id = need("D1_DATABASE_ID");
    const databaseName = env.D1_DATABASE_NAME?.trim();
    if (databaseName) d1[0].database_name = databaseName;
  }

  const kv = config.kv_namespaces ?? [];
  if (kv.length !== 1 || kv[0].binding !== "OAUTH_KV") problems.push("the template must have exactly one KV namespace, OAUTH_KV");
  else kv[0].id = need("KV_NAMESPACE_ID");

  // The public origin: MCP_RESOURCE, the OAuth callback and the protected-resource metadata all follow it.
  const publicUrl = need("PUBLIC_URL");
  let host;
  if (publicUrl) {
    let url;
    try {
      url = new URL(publicUrl);
    } catch {
      problems.push("PUBLIC_URL must be an absolute URL such as https://bus.example.com");
    }
    if (url) {
      if (url.protocol !== "https:") problems.push("PUBLIC_URL must use https");
      if (url.pathname !== "/" || url.search || url.hash) problems.push("PUBLIC_URL must be an origin with no path, query or fragment");
      // The Worker is only served on the default port: a custom domain route matches the hostname,
      // so MCP_RESOURCE and the OAuth callback would name an origin nothing answers on.
      if (url.port) problems.push("PUBLIC_URL must not have a port");
      host = url.hostname;
      // A workers.dev host is <worker name>.<account subdomain>.workers.dev; any other name serves another Worker.
      if (host.endsWith(".workers.dev")) {
        const labels = host.split(".");
        if (labels.length !== 4 || labels[0] !== config.name) {
          problems.push(`a workers.dev PUBLIC_URL must be https://${config.name}.YOUR_SUBDOMAIN.workers.dev`);
        }
      }
      config.vars = { ...config.vars, MCP_RESOURCE: `${url.origin}/mcp` };
    }
  }
  // A custom domain is attached by the deploy; a workers.dev host needs no route. Once the domain
  // exists, later deploys that don't change it need no zone permission on the API token.
  if (host && !host.endsWith(".workers.dev")) {
    config.routes = [{ pattern: host, custom_domain: true }];
    // One canonical origin: the OAuth callback is built from MCP_RESOURCE.
    config.workers_dev = false;
  }

  // Hosted vars: the template's names only, so a typo can't add a var the code never reads.
  for (const name of Object.keys(template.vars ?? {})) {
    if (name === "MCP_RESOURCE") continue;
    const value = env[name] ?? hostedDefaults[name];
    if (value !== undefined) config.vars[name] = value.trim();
  }
  for (const name of ["MESSAGE_RETENTION_DAYS", "MAX_RETENTION_DAYS", "MIN_GITHUB_ACCOUNT_AGE_DAYS"]) {
    const value = config.vars?.[name];
    if (value && !/^\d+$/.test(value)) problems.push(`${name} must be a whole number of days, or empty`);
  }
  if (config.vars && !signupModes.has(config.vars.SIGNUP_MODE)) problems.push("SIGNUP_MODE must be invite, waitlist or open");
  if (config.vars?.LEGAL_PAGES === "1" && !config.vars.LEGAL_OPERATOR) problems.push("LEGAL_PAGES=1 needs LEGAL_OPERATOR");

  // Rate limiter namespace IDs are unique per account, so the template's 1001-1005 must be replaced.
  const seen = new Set();
  for (const limiter of config.ratelimits ?? []) {
    const name = `${limiter.name}_NAMESPACE_ID`;
    const id = need(name);
    if (!id) continue;
    if (!/^[1-9]\d*$/.test(id)) problems.push(`${name} must be a positive integer`);
    if (seen.has(id)) problems.push(`${name} repeats namespace ID ${id}; each limiter needs its own`);
    seen.add(id);
    limiter.namespace_id = id;
  }

  // Analytics Engine is optional (decision 11): keep the template's dataset, rename it, or drop it.
  const dataset = env.USAGE_DATASET?.trim();
  if (dataset === "none") delete config.analytics_engine_datasets;
  else if (dataset) {
    for (const binding of config.analytics_engine_datasets ?? []) binding.dataset = dataset;
  }

  // Last line of defence: nothing that still points at the template's placeholders.
  for (const db of config.d1_databases ?? []) if (isZeros(db.database_id)) problems.push("the D1 database_id is still the all-zero placeholder");
  for (const ns of config.kv_namespaces ?? []) if (isZeros(ns.id)) problems.push("the KV namespace id is still the all-zero placeholder");
  for (const limiter of config.ratelimits ?? []) {
    if (templateLimiterIds.has(String(limiter.namespace_id))) {
      problems.push(`${limiter.name} still uses the template's namespace ID ${limiter.namespace_id}; pick one unique in your account`);
    }
  }
  const resource = config.vars?.MCP_RESOURCE ?? "";
  if (!resource.startsWith("https://") || /\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(resource)) {
    problems.push(`MCP_RESOURCE is not a public https URL (${resource || "missing"})`);
  }

  if (problems.length) throw new ConfigError([...new Set(problems)].join("\n"));
  return config;
}

export function renderProductionConfig(config) {
  return "// Generated by scripts/production-config.mjs from wrangler.jsonc. Do not edit or commit.\n"
    + JSON.stringify(config, null, 2) + "\n";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = new URL("../", import.meta.url);
  const templatePath = process.argv[2] ?? fileURLToPath(new URL("wrangler.jsonc", root));
  const outputPath = process.argv[3] ?? fileURLToPath(new URL("wrangler.production.jsonc", root));
  try {
    const config = buildProductionConfig(readFileSync(templatePath, "utf8"), process.env);
    writeFileSync(outputPath, renderProductionConfig(config));
    // IDs are not secrets, but only the outcome is printed so logs stay short.
    console.log(`production-config: wrote ${outputPath} for ${config.vars.MCP_RESOURCE} (SIGNUP_MODE=${config.vars.SIGNUP_MODE})`);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(`production-config: refusing to write ${outputPath}:\n${error.message.replace(/^/gm, "  - ")}`);
    process.exit(1);
  }
}
