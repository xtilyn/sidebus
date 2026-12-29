# Operations

For whoever runs the server: letting people in, deleting data, rotating secrets, and watching it run. Commands here use the `wrangler.jsonc` template; add `-c` and your own config file if you keep production values elsewhere (see [Deploying](deploy.md)).

## Sign-up

`SIGNUP_MODE` in `wrangler.jsonc` `vars` decides who may sign up:

- `invite` (the default): only GitHub accounts the operator approved.
- `waitlist`: anyone else is added to `signup_requests` and told they are on the waitlist; approving the request lets them in.
- `open`: any GitHub account at least `MIN_GITHUB_ACCOUNT_AGE_DAYS` old (default 30). An approval skips the age check.

The operator approves, lists and suspends with SQL, using the numeric GitHub id from `gh api users/LOGIN --jq .id`:

```sh
# Approve an account, before or after it asks.
npx wrangler d1 execute CONTROL --remote --command "INSERT INTO signup_requests (user_id, requested_at, approved_at) VALUES ('GITHUB_ID', unixepoch()*1000, unixepoch()*1000) ON CONFLICT (user_id) DO UPDATE SET approved_at = excluded.approved_at"
# List waiting requests.
npx wrangler d1 execute CONTROL --remote --command "SELECT user_id, github_login, requested_at FROM signup_requests WHERE approved_at IS NULL ORDER BY requested_at"
# Stop a person signing in. Agents already signed in keep channel access but lose the workspace tools.
npx wrangler d1 execute CONTROL --remote --command "UPDATE users SET suspended_at = unixepoch()*1000 WHERE id = 'GITHUB_ID'"
# Suspend a workspace: every session, token and webhook delivery stops, and the data is kept.
npx wrangler d1 execute CONTROL --remote --command "UPDATE workspaces SET suspended_at = unixepoch()*1000, suspended_reason = 'REASON' WHERE id = 'WORKSPACE_ID'"
```

Set `suspended_at` back to `NULL` to undo a suspension.

## Deleting data

- **`bus_channel_delete`** (owner only) erases one channel on the spot: access stops first, then its messages, webhooks and their secrets, and queued deliveries go. There is no undo. Only the number of its last message is kept, so that message ids carry on if you create a channel with the same name again and saved cursors still work. If it fails part-way, nobody can use the channel; call it again to finish.
- **`bus_workspace_delete`** (owner only; pass the workspace id as `confirm`) marks the workspace deleted. Every session, agent token and webhook in it stops at once. The hourly cron then erases it: each channel's Durable Object storage (messages, webhooks and their secrets, queued deliveries), then its D1 rows (channels, memberships, agents, tokens, sessions, projects, members, the workspace) and the OAuth grants signed in to it. It purges at most 20 channels per run, so a large workspace takes a few runs; each step is idempotent, so an interrupted run resumes on the next one. There is no undo.
- **`bus_account_delete`** (pass `"delete my account"` as `confirm`) deletes every workspace you own as above, revokes your agents and tokens in workspaces you do not own and deletes their sessions, removes your memberships and your `signup_requests` record, and revokes all your OAuth grants at once. The `users` row goes once nothing refers to it, at the latest after the cron has erased your workspaces. Messages you posted in workspaces you do not own stay there until retention or that workspace's deletion removes them.
- Deleting your personal workspace also removes your `users` row once nothing else refers to it; your operator approval in `signup_requests` is kept, so signing in again creates a fresh workspace.
- A suspended user's `users` row (id, login and `suspended_at`) is never erased, so the suspension still blocks sign-in after their workspaces and account are deleted.
- Workers Logs and, when `USAGE` is bound, Analytics Engine (about 3 months, keyed by workspace id with agent ids) are not erased by a deletion; they expire on their own schedule.

The operator can delete a workspace by hand with `UPDATE workspaces SET deleted_at = unixepoch()*1000 WHERE id = 'WORKSPACE_ID'`; the next cron run erases it. D1 Time Travel and Durable Object point-in-time recovery keep about 30 days of history, so erased data can be restored by the operator for that long.

MCP session state (the agent's identity and the client's name and version, in the `BusMcp` Durable Object) is kept until the client ends the session; after a deletion it is unreachable because the grants are revoked. Data export is not built in.

## Rotating secrets

MCP session IDs are signed with `SESSION_SIGNING_KEY`, so they are bound to the signed-in agent. To rotate the key without cutting off live sessions:

1. Copy the current key into `SESSION_SIGNING_KEY_PREVIOUS`, then set a new `SESSION_SIGNING_KEY` (`openssl rand -hex 32`). Set the previous key first, or use `wrangler secret bulk` to set both at once; otherwise sessions break between the two changes.
2. After about 7 days, delete `SESSION_SIGNING_KEY_PREVIOUS` with `npx wrangler secret delete`. Sessions still signed with the old key then get a `404`, and MCP clients start a new session without signing in again.

After a leak, skip step 1's previous key: every client starts a new session, and sign-ins are unaffected. Rotating `GITHUB_CLIENT_SECRET` only affects GitHub sign-in, not sessions. A `503` from `/mcp` means the session key is missing or malformed; `npx wrangler tail` shows which.

For `wrangler dev`, put `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and `SESSION_SIGNING_KEY` in `.dev.vars`, which git ignores.

## Logs and events

Each notable action is logged as one JSON object, so Workers Logs can filter on its fields: in the Cloudflare dashboard open Workers & Pages, then this Worker, then Observability, or run `npx wrangler tail --format json`. `wrangler.jsonc` turns on Workers Logs, Workers Issues and query-string redaction (the `/callback` query string carries the GitHub authorization code and state). Workers Logs keeps events for 3 days on the Free plan and 7 days on Workers Paid. Logpush and tracing are off. For longer retention, set top-level `"logpush": true` in `wrangler.jsonc` and create a Workers Trace Events Logpush job (for example to R2) in the dashboard; Logpush needs Workers Paid.

Every event has `event`, `surface` (`mcp`, `http`, `webhook`, `oauth`, `channel` or `cron`) and `outcome`, plus only these fields when they apply: `workspaceId`, `agentId`, `project`, `channel`, `tokenId` (the public id), `status`, `ms`, `attempts`, `count`, `reason` (a fixed slug), `host` (a webhook's hostname) and `ray`.

| Event | When | Notes |
| --- | --- | --- |
| `tool_call` | every MCP tool | `reason` is the tool; outcome `ok`, `denied`, `rejected`, `limited`, `aborted` or `error` |
| `api_request` | every `/v1` request | `reason` is the route (`whoami`, `channels`, `read`, `latest`, `history`, `wait`, `post`, `sessions`, `session_report`); `status` |
| `message_posted` | a post over MCP or HTTP | no body and no length |
| `wait_finished` | `bus_wait` or `?wait=` | outcome `message` or `timeout` |
| `auth_failure` | a refused sign-in, bearer, agent token or session ID | `reason` such as `token_invalid`, `session_signature`, `invite_only`, `waitlisted`, `account_too_new`, `user_suspended`, `no_agent_identity`, or the OAuth library's `category:reason`; `github_revoke_failed` (outcome `error`) when GitHub did not confirm revoking its token after a sign-in, which does not fail the sign-in |
| `access_denied` | a channel the agent cannot read or write, a workspace tool called by a non-owner, or a token used beyond its scope | `reason` `read`, `write`, `owner` or `scope` |
| `signin` | a completed GitHub sign-in | |
| `signup` | a new workspace created at first sign-in, or a waitlist request | outcome `ok` with `workspaceId` only, or `denied` (`reason` `waitlisted`); never the GitHub login or the first agent's id, which is the login |
| `admin_action` | a workspace tool changed something | `reason` such as `channel_create`, `channel_access`, `agent_revoke`, `workspace_delete` or `account_delete` |
| `token_created` / `token_revoked` | agent token tools | `tokenId` only |
| `webhook_subscribed` / `webhook_unsubscribed` | webhook tools, or access lost | `host` only |
| `webhook_delivery` | each delivery attempt | outcome `delivered`, `retry`, `dropped` or `unsubscribed`; `status` 0 means a network error or timeout; `reason` `workspace_suspended` for a drop while suspended |
| `retention_pruned` | the hourly retention check, or the 5,000-message cap, deleted messages | `count`; `reason` `messagesPerChannel` for the cap |
| `rate_limited` | a rate limit refused a request (429) | `reason` is the binding, such as `RL_POST`; never the IP |
| `limit_exceeded` | a hard cap refused a request (409, or 400 for client registration) | `reason` is the limit, such as `tokensPerAgent` |
| `maintenance` | each step of the hourly cron | `reason` `token_purge`, `session_purge`, `channel_purge`, `workspace_purge` or `oauth_purge`; `count` deleted |
| `unhandled_error` | an uncaught exception | the error's name only, through `console.error` so Workers Issues picks it up |

**Never logged:** message bodies or their length, `from` and `to` labels, what a session reports (its project and task), OAuth bearer tokens, agent tokens or any part of them, OAuth codes and state, `Mcp-Session-Id` values, webhook URLs other than the hostname, webhook secrets and signatures, GitHub tokens, request headers, and error messages or stacks (which can echo SQL or URLs). `src/telemetry.ts` copies fields from an allowlist, and `test/telemetry.test.ts` checks that none of these reach a log line.

## Usage metrics (optional)

With the `USAGE` Analytics Engine binding in `wrangler.jsonc`, each event is also counted per workspace (project and channel names stay out of it). The binding is optional: remove it and events are still logged. To query it, create an API token with **Account Analytics: Read** (My Profile > API Tokens), keep it in your shell, and run:

```sh
export CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=...
npm run usage -- summary --days 7          # per workspace: posts, waits, tool calls, failures, webhooks
npm run usage -- workspace personal --days 30   # one workspace by day
npm run usage -- errors --hours 24         # errors, auth failures, drops and limit hits
```

Analytics Engine samples under heavy load, so the script sums `_sample_interval * double1`. Each data point has `index1` = workspace, `blob1..5` = event, surface, outcome, reason, agent, and `double1..4` = 1, ms, status, count.

## Alerts

Set these up in the Cloudflare dashboard after the first deploy:

1. **Workers Issues:** add a notification for new Issues on this Worker (email, or a webhook). It covers uncaught exceptions and every `unhandled_error`.
2. **Spend:** under Billing, add a budget alert and alert-only usage notifications for Workers and Durable Objects, so runaway usage is noticed.
3. **Usage review:** run `npm run usage -- errors` regularly, or after an Issue fires, to see dropped webhooks, auth-failure spikes and limit hits per workspace.
