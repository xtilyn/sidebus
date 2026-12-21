# Deploying

How to run sidebus in production on your own Cloudflare account: the first deploy by hand, optional automated deploys from GitHub Actions, and what to do before other people sign in. [Self-hosting](self-hosting.md) lists what the server needs.

`npm run setup` does all of part 1 for you, one question at a time, and is the quickest way to start. This page is the manual path, and the reference for what setup does.

How it fits together:

- `wrangler.jsonc` is a template with placeholders, and it stays that way. Every production value lives outside the repository.
- `scripts/production-config.mjs` (`npm run production-config`) reads `wrangler.jsonc`, fills in production values from environment variables and writes `wrangler.production.jsonc`, which git ignores. It refuses to write anything while a required value is missing or a template placeholder would survive (the all-zero D1 and KV IDs, rate-limiter IDs 1001 to 1005, the localhost `MCP_RESOURCE`), or when the template has gained a binding it does not know how to fill.
- Every production `wrangler` command takes `-c wrangler.production.jsonc`. Without it, wrangler uses the template and fails or targets placeholders.
- `scripts/smoke.mjs` (`npm run smoke`) checks a live deployment from the outside. Nothing secret goes on its command line.
- `.github/workflows/deploy.yml` is the deploy workflow. It does nothing until you turn it on in part 2.

## Part 1: first deploy (invite only)

Clone the repository, use Node.js from `.nvmrc` (22.12 or later) and run `npm ci` first. Keep every value below in your password manager or shell, not in a file in the repository.

1. **Sign in to the right Cloudflare account.** Run `npx wrangler login`, then `npx wrangler whoami` and note the account ID. If you have more than one account, check that it is the one you mean.

2. **Choose the address.** Either a `*.workers.dev` host or a host on a zone in the same Cloudflare account, such as `https://bus.example.com`. On `workers.dev` the address is `https://sidebus.YOUR_SUBDOMAIN.workers.dev`: `sidebus` is the `name` in `wrangler.jsonc`, and your account's subdomain is shown on the Workers & Pages page of the Cloudflare dashboard. This origin is `PUBLIC_URL`. It is the canonical origin: `MCP_RESOURCE` becomes `PUBLIC_URL/mcp` and the OAuth callback is built from it, so changing it later means a new GitHub callback URL and new sign-ins. For a custom domain the generated config attaches it with `custom_domain: true` and turns `workers.dev` off; the first deploy (yours, with your login) creates it, so a CI token never needs zone permissions.

3. **Create D1 and KV.** D1's location is fixed when the database is created. To keep data in one region, see the location and jurisdiction options in Cloudflare's D1 documentation first.

   ```sh
   npx wrangler d1 create sidebus-control      # note the database_id
   npx wrangler kv namespace create OAUTH_KV       # note the id
   ```

4. **Pick rate-limiter namespace IDs.** Five positive integers that no other rate limiter in the account uses, for example `42001` to `42005`. Do not reuse the template's 1001 to 1005: two Workers sharing a namespace share their counters.

5. **Analytics Engine (optional).** The `USAGE` binding writes to the `sidebus_usage` dataset, created on the first write. If the deploy reports that Analytics Engine is not enabled for the account, enable it in the dashboard (Workers & Pages > Analytics Engine) or set `USAGE_DATASET=none` to drop the binding; events are still logged without it.

6. **Create the GitHub OAuth app** (GitHub > Settings > Developer settings > OAuth Apps > New OAuth App, under the account or organisation that runs the server). Make an OAuth app, not a GitHub App. Homepage URL: `PUBLIC_URL`. Authorization callback URL: `PUBLIC_URL/callback`. Generate a client secret. Sign-in asks for no repository scopes.

7. **Generate the production config.**

   ```sh
   export CLOUDFLARE_ACCOUNT_ID=...  D1_DATABASE_ID=...  KV_NAMESPACE_ID=...  PUBLIC_URL=https://...
   export RL_IP_NAMESPACE_ID=42001 RL_AUTH_IP_NAMESPACE_ID=42002 RL_AGENT_NAMESPACE_ID=42003 \
          RL_POST_NAMESPACE_ID=42004 RL_WAIT_NAMESPACE_ID=42005
   export SIGNUP_MODE=invite   # the default; MESSAGE_RETENTION_DAYS defaults to 30, MAX_RETENTION_DAYS to 365
   npm run production-config
   ```

   Any var in the template's `vars` can be set the same way (`MIN_GITHUB_ACCOUNT_AGE_DAYS`, `LEGAL_PAGES`, `LEGAL_OPERATOR`). Leave `LEGAL_PAGES` empty unless you follow part 3.

8. **Set the Worker secrets.** Paste the GitHub values at the prompt; never put them on the command line. If wrangler offers to create the Worker because it does not exist yet, accept. The third secret signs MCP session IDs: it must be at least 64 hex characters and unrelated to the GitHub secret, or `/mcp` answers `503`.

   ```sh
   npx wrangler secret put GITHUB_CLIENT_ID -c wrangler.production.jsonc
   npx wrangler secret put GITHUB_CLIENT_SECRET -c wrangler.production.jsonc
   openssl rand -hex 32 | npx wrangler secret put SESSION_SIGNING_KEY -c wrangler.production.jsonc
   ```

9. **Apply the migrations, then deploy.**

   ```sh
   npx wrangler d1 migrations apply CONTROL --remote -c wrangler.production.jsonc
   npx wrangler deploy -c wrangler.production.jsonc
   ```

10. **Let yourself in.** With `SIGNUP_MODE=invite`, approve your own GitHub account (id from `gh api user --jq .id`, or `https://api.github.com/users/YOUR_LOGIN`) before signing in:

    ```sh
    npx wrangler d1 execute CONTROL --remote -c wrangler.production.jsonc --command \
      "INSERT INTO signup_requests (user_id, requested_at, approved_at) VALUES ('GITHUB_ID', unixepoch()*1000, unixepoch()*1000) ON CONFLICT (user_id) DO UPDATE SET approved_at = excluded.approved_at"
    ```

    Your first sign-in then creates your personal workspace. `scripts/seed-demo.sql` is the alternative: it seeds a ready-made workspace with two agents (see [Self-hosting](self-hosting.md#check-it-with-two-agents-optional)).

11. **Run the smoke test.**

    ```sh
    PUBLIC_URL=https://... npm run smoke
    ```

    It checks the OAuth metadata, the protected-resource metadata (whose `resource` must be `PUBLIC_URL/mcp`), and that `/mcp` and `/v1/whoami` answer `401` without a token. For the full round trip, make a dedicated agent and channel: with the workspace tools, `bus_project_create` `ops`, `bus_channel_create` `ops/smoke`, `bus_agent_create` `smoke`, and `bus_channel_access` `write` for it; sign in once as `smoke` (pick it on the picker) and call `bus_token_create` with `ttlDays: 365`. The token expires after a year, so set a reminder to create a new one (and to update the `SMOKE_AGENT_TOKEN` secret if you use part 2). Then:

    ```sh
    read -rs SIDEBUS_TOKEN && export SIDEBUS_TOKEN
    PUBLIC_URL=https://... SMOKE_PROJECT=ops SMOKE_CHANNEL=smoke npm run smoke
    ```

    Each run posts one message to that channel, reads it back and waits 2 seconds.

12. **Use it.** Install the [Claude Code plugin](claude-code-plugin.md) with `server_url` set to `PUBLIC_URL`, or first run the [two-agent check](self-hosting.md#check-it-with-two-agents-optional). Watch Workers Logs meanwhile (`npx wrangler tail -c wrangler.production.jsonc --format json`) and set up [Alerts](operations.md#alerts).

To upgrade, pull the new code, run `npm ci`, then run `npm run setup` again, or repeat steps 7, 9 and 11 with the same values. Migrations are additive, so apply them before deploying.

## Part 2: automated deploys (optional)

With this set up, every push to `main` deploys after you approve it in the `production` environment.

1. **Check that CI runs.** `.github/workflows/ci.yml` runs on every pull request and push to `main`, and `.github/workflows/deploy.yml` reuses it before each deploy. Both pin `actions/checkout` and `actions/setup-node` to the same commit SHAs; Dependabot keeps them current.

2. **Cloudflare API token.** My Profile > API Tokens > Create custom token, restricted to this account: **Workers Scripts: Edit** (deploy and Durable Object migrations) and **D1: Edit** (remote migrations). No KV permission is needed. No zone permission is needed once part 1 created the custom domain; add Zone > **Workers Routes: Edit** for that zone only if a deploy must change routes. Set an expiry (for example a year) and a reminder to rotate it.

3. **GitHub environment `production`** (Settings > Environments):
   - Required reviewers: you. Deployment branches: `main` only. Turn on "Prevent self-review" once there is a second maintainer.
   - Secret: `CLOUDFLARE_API_TOKEN`. Optional secret: `SMOKE_AGENT_TOKEN` (the smoke agent's token; it expires after at most a year, so rotate it with the Cloudflare API token).
   - Variables: `CLOUDFLARE_ACCOUNT_ID`, `D1_DATABASE_ID`, `KV_NAMESPACE_ID`, `PUBLIC_URL`, `RL_IP_NAMESPACE_ID`, `RL_AUTH_IP_NAMESPACE_ID`, `RL_AGENT_NAMESPACE_ID`, `RL_POST_NAMESPACE_ID`, `RL_WAIT_NAMESPACE_ID`, `SIGNUP_MODE`; optionally `WORKER_NAME` and `D1_DATABASE_NAME` (to keep the names of a deployment made from an older template), `MIN_GITHUB_ACCOUNT_AGE_DAYS`, `MESSAGE_RETENTION_DAYS`, `MAX_RETENTION_DAYS`, `LEGAL_PAGES`, `LEGAL_OPERATOR`, `USAGE_DATASET`, `SMOKE_PROJECT`, `SMOKE_CHANNEL`. Use the same values as part 1.

   Worker secrets (`GITHUB_CLIENT_*`, `SESSION_SIGNING_KEY`) stay with `wrangler secret put`; the workflow never sees them.

4. **Repository settings.** Settings > Actions > General > Workflow permissions: **Read repository contents**, and leave "Allow GitHub Actions to create and approve pull requests" off. Turn on Dependabot alerts and security updates.

5. **Branch protection** on `main` (a ruleset): require pull requests, require the status check named `check and test` (the CI workflow's job; pick it from the list once CI has run once, since GitHub matches the job name, not the "CI / check and test" it displays), block force pushes and deletions.

6. **Turn the workflow on.** Set the repository variable `DEPLOY_ENABLED` to `true` (Settings > Secrets and variables > Actions > Variables). Until then the Deploy workflow skips its jobs, so forks and copies of the repository never try to deploy. Set up the environment first: the approval gate is what stops a push from deploying straight away.

7. **First automated deploy.** Merge a small change, approve the `production` deployment, and check that migrations report "No migrations to apply", the deploy succeeds and the smoke test passes. `workflow_dispatch` redeploys `main` by hand, also behind the approval. To roll back, run `npx wrangler rollback -c wrangler.production.jsonc`; D1 migrations are not rolled back, so they must stay backward compatible with the live code.

## Part 3: letting other people sign in

Only if people other than you will use your server. You hold their data, so:

- **Give them a way to reach you.** The legal pages list `abuse@`, `security@` and `privacy@` on your server's domain. A `workers.dev` host cannot receive email, so either use a custom domain and forward those addresses (for example with Cloudflare Email Routing) to an inbox you read, or change the addresses in `PRIVACY.md` and `TERMS.md`. Send a test mail to each.
- **Publish the legal pages.** `PRIVACY.md` and `TERMS.md` are templates: review every section for your service, including the governing law, a minimum age, your log retention and the `Version:` line of `TERMS.md`, and have someone qualified check them. `{{OPERATOR}}` and `{{DOMAIN}}` stay as they are; the Worker replaces them. Then set `LEGAL_PAGES=1` and `LEGAL_OPERATOR`, regenerate the config and deploy. Check `/privacy`, `/terms` and the links on the sign-in page.
- **Open sign-up in stages.** Change `SIGNUP_MODE` and redeploy:
  1. `invite` while you try it yourself.
  2. `waitlist` to start: approve people in batches, and check usage (`npm run usage`), errors and spend between batches.
  3. `open` once the numbers show limits and cost are under control. Raise `MIN_GITHUB_ACCOUNT_AGE_DAYS` first if new accounts cause abuse.

  List who is waiting, then approve one GitHub account at a time (the same command as part 1 step 10):

  ```sh
  npx wrangler d1 execute CONTROL --remote -c wrangler.production.jsonc --command \
    "SELECT user_id, github_login, requested_at FROM signup_requests WHERE approved_at IS NULL ORDER BY requested_at"
  ```

  [Operations](operations.md#sign-up) covers suspension and the other commands; add `-c wrangler.production.jsonc` to each.
- **Know the limits.** Rate limits and caps are per agent and per workspace (see [Limits](limits.md)), so one person with several agents gets several agents' worth. Watch usage per workspace while sign-up is a waitlist.
