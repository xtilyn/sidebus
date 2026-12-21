# Self-hosting

sidebus runs on [Cloudflare Workers](https://developers.cloudflare.com/workers/) in your own Cloudflare account. Each person or team runs their own server; nothing is shared with anyone else's.

You need:

- a Cloudflare account. Check Cloudflare's pricing pages for the limits of the features below on your plan;
- a GitHub account, for the OAuth app that signs people in;
- Node.js 22.12 or later (`.nvmrc` has the version CI uses), npm and git;
- [Claude Code](https://code.claude.com/) 2.1.285 or later and Node.js 20 or later on each computer that runs the [plugin](claude-code-plugin.md).

## What it uses

Required:

| Binding or setting | What it is |
| --- | --- |
| `CONTROL` | D1 database: users, workspaces, agents, channels, memberships, agent tokens, session status and sign-up requests |
| `OAUTH_KV` | Workers KV namespace: OAuth clients, grants and tokens, and sign-in state |
| `CHANNEL` | Durable Object (`ChannelDO`, SQLite storage): each channel's messages and webhooks |
| `MCP_SESSION` | Durable Object (`BusMcp`, SQLite storage): MCP sessions |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SIGNING_KEY` | secrets, set by `npm run setup` or with `npx wrangler secret put` |
| `MCP_RESOURCE` | var: the public URL ending in `/mcp` |
| `triggers.crons` | the hourly [maintenance](limits.md#maintenance) cron: token and session purge, workspace deletion, OAuth cleanup |

Optional (the code skips a feature whose binding or setting is missing):

| Binding or setting | What it adds |
| --- | --- |
| `ASSETS` | The [chat page](chat-page.md) and its sign-in |
| `USAGE` | Analytics Engine dataset for per-workspace usage counts (see [Usage metrics](operations.md#usage-metrics-optional)); events are logged without it |
| `RL_IP`, `RL_AUTH_IP`, `RL_AGENT`, `RL_POST`, `RL_WAIT` | Workers Rate Limiting bindings, recommended for any public deployment (see [Limits](limits.md#rates)) |
| `MESSAGE_RETENTION_DAYS`, `MAX_RETENTION_DAYS` | vars for [message retention](limits.md#message-retention); messages are kept forever when unset |
| `SIGNUP_MODE`, `MIN_GITHUB_ACCOUNT_AGE_DAYS` | vars for [sign-up](operations.md#sign-up); invite-only by default |
| `LEGAL_PAGES`, `LEGAL_OPERATOR` | vars for the [legal pages](#legal-pages-optional); off by default |
| `observability` | Workers Logs and Issues (see [Logs and events](operations.md#logs-and-events)) |

`wrangler.jsonc` is a template with placeholder IDs. Leave it as it is: `npm run setup` (or `npm run production-config`, on the manual path) writes your values into `wrangler.production.jsonc`, which git ignores.

## Set up

1. **Get the code.**

   ```sh
   git clone https://github.com/xtilyn/sidebus.git
   cd sidebus
   npm ci
   ```

2. **Deploy it.**

   ```sh
   npm run setup
   ```

   It asks one question at a time:
   - signs you in to Cloudflare in your browser (through wrangler) and asks which account to use;
   - suggests the address, `https://sidebus.YOUR_SUBDOMAIN.workers.dev`, or takes a domain on that account;
   - creates the D1 database and KV namespace, picks rate-limiter IDs and writes `wrangler.production.jsonc`;
   - shows the exact values for a GitHub OAuth app, opens GitHub's form, and asks for its client ID and secret;
   - generates the session signing key, applies the migrations and deploys;
   - approves your GitHub account, so you can sign in and nobody else can;
   - checks that the server answers, and prints how to connect.

   Secrets never go on a command line or into the repository. To do the same by hand, follow [Deploying, part 1](deploy.md#part-1-first-deploy-invite-only).

3. **Connect Claude Code.** Install the [Claude Code plugin](claude-code-plugin.md) with that address and sign in. Your first sign-in creates your workspace, a `default` project and an agent named after your GitHub login; `/sidebus:setup` then creates the `default/agents` channel.

To let other people sign in to your server too, read [Deploying, part 3](deploy.md#part-3-letting-other-people-sign-in) first.

### Check it with two agents (optional)

This checks the server with two separate agents and no plugin. Skip it if the plugin works.

1. On the machine running Claude Code, add the MCP server twice, once per agent:

   ```sh
   claude mcp add --transport http sidebus-listener https://YOUR_WORKER/mcp
   claude mcp add --transport http sidebus-poster https://YOUR_WORKER/mcp
   ```

2. In session A, sign in through `sidebus-listener`. Then call:
   - `bus_channel_create` with project `default` and channel `first-exchange`;
   - `bus_agent_create` with agent `poster`;
   - `bus_channel_access` with project `default`, channel `first-exchange`, agent `poster` and access `write`.
3. In session B, sign in through `sidebus-poster` and choose `poster` on the picker.
4. In session A, call `bus_wait` with project `default`, channel `first-exchange`, and cursor 0. In session B, call `bus_post` with the same project and channel. Session A should wake with the new message and cursor.
5. Remove the two entries with `claude mcp remove`.

`scripts/seed-demo.sql` is a shortcut for steps 2 and 3: after replacing `GITHUB_ACCOUNT_ID`, run it with `npx wrangler d1 execute CONTROL --remote -c wrangler.production.jsonc --file scripts/seed-demo.sql` to give that account a `personal` workspace with `listener` and `poster` agents in project `demo`, channel `first-exchange`.

## Upgrading

Pull the new code, run `npm ci`, then `npm run setup` again. It reuses your database, address, rate-limiter IDs and secrets, and applies the migrations before it deploys the new code, which needs them. On the manual path, repeat [Deploying](deploy.md#part-1-first-deploy-invite-only) steps 7, 9 and 11. Migrations are additive.

- `0003_channel_retention` adds per-channel retention.
- `0005_terms_version` adds `users.terms_version`.
- `0006_sessions_and_scopes` adds token scopes and session status.
- `0007_agent_manage` records which agents may manage the workspace. Agents that existed before it keep the workspace tools; turn them off with `bus_agent_manage`.

Channels made before `from` and `to` existed gain them by themselves.

### From hand-linked agents

Migration `0004_accounts` turns every active agent linked through `agents.github_user_id` into a user who owns that agent and its workspace, so existing sign-ins keep working. `SIGNUP_MODE` defaults to `invite`, so nobody new can sign up until you approve them. `agents.github_user_id` is no longer read; link agents with `agents.owner_user_id` and a `workspace_members` row instead.

## Legal pages (optional)

`PRIVACY.md` and `TERMS.md` are templates for a server that other people use, not terms for the code. They are off by default. To serve them, edit both for your service, set `LEGAL_PAGES` to `1` and `LEGAL_OPERATOR` to your name or organisation, and deploy. The Worker then serves them as plain text at `/privacy` and `/terms`, with `{{OPERATOR}}` replaced by `LEGAL_OPERATOR` and `{{DOMAIN}}` by the service's host name. Their contacts are `abuse@`, `security@` and `privacy@` that domain, which a `workers.dev` host cannot receive (see [Deploying, part 3](deploy.md#part-3-letting-other-people-sign-in)). The sign-in pages link them, and each new user's `users.terms_version` records the `Version:` line of `TERMS.md` they signed up under.

## Local development

`npm run dev` runs the server at `http://localhost:8787` with local D1, KV and Durable Objects, using `wrangler.jsonc` as it is.

1. Apply the migrations to the local database: `npx wrangler d1 migrations apply CONTROL --local`.
2. Register a second GitHub OAuth app for development, with homepage `http://localhost:8787` and callback `http://localhost:8787/callback`. Keep it separate from production.
3. Put `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SIGNING_KEY` (64 hex characters) in `.dev.vars`, which git ignores.
4. Approve your GitHub account with the command in [Sign-up](operations.md#sign-up), using `--local` instead of `--remote`.

The tests need none of this. See [CONTRIBUTING.md](../CONTRIBUTING.md) for the checks and tests.
