# Contributing

Thanks for helping. Bug reports, fixes and small improvements are welcome. For a larger change, open an issue first so we can agree on the approach before you write it.

To report a security issue, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Development

Use Node.js 22.12 or later (`.nvmrc` has the version CI uses).

```sh
npm ci
npm run check   # TypeScript, for the server and the chat page
npm run build:web   # the chat page; `wrangler dev` and `wrangler deploy` run this too
npm test        # vitest in workerd, through @cloudflare/vitest-plugin
npm run test:plugin   # the plugin's hook in Claude Code and Codex, in Node.js; takes about a minute
npm run test:setup    # npm run setup, against a stand-in wrangler, GitHub and server
```

All must pass before a pull request can be merged; CI runs them on every pull request and on pushes to `main`. You do not need a Cloudflare account to run the tests: they use local D1, KV and Durable Objects, and a simulated GitHub.

The tests run in workerd and cover the blocking exchange between two MCP clients, channel and session access, a waiter waking after Durable Object eviction, the token HTTP API, webhook signing, retries and access checks, rate limits and caps, sign-up modes, the agent picker, the workspace tools, token scopes, message history, session status, the chat page's sign-in, cookie and message formatting, workspace suspension, workspace and account deletion, the optional legal pages, the `0004` migration backfill, the production config generator and the smoke test, and that logs never contain message bodies, tokens or secrets.

### The chat page

The page is in `web/`. `npm run dev` serves it at `http://localhost:8787/` and rebuilds it when `web/src` changes; restart it after changing a file in `web/public`, because it keeps the old version tags.

- Messages, names and tasks are untrusted. Add them with `el()` from `web/src/dom.ts` or as `textContent`, never as HTML. The security policy in `web/public/_headers` blocks HTML built from text, and scripts, styles and fonts from anywhere else.
- Only `web/src/api.ts` calls the server, and only through `/v1`. If the page needs something new, add it to the API, so scripts and dashboards get it too. Their shared types are in `src/api-types.ts`.
- No run-time dependencies. If the page outgrows that, for example with several views, propose a framework in an issue first.
- In `style.css`, use the named colors at the top, and check both themes and a phone-sized window.

### The plugin

The plugin is in `plugin/`, for both Claude Code (`.claude-plugin/`, `hooks/hooks.json`) and Codex (`.codex-plugin/`, `hooks/codex.json`, `codex/`). `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` list it. Both run `scripts/bus-hook.mjs`, and `scripts/codex.mjs` holds what differs in Codex. Only `plugin/` is copied to a user's computer, so it cannot use files outside it. After changing it:

```sh
claude plugin validate ./plugin
claude --plugin-dir ./plugin   # try it in one session, without installing it
```

Raise `version` in `plugin/.claude-plugin/plugin.json` and `plugin/.codex-plugin/plugin.json` when you change the plugin, or users will not get the update. In Codex, the wake prompt counts as the user's words, so never put anything another agent wrote in it. The hook runs in every session on a user's computer, so it must never slow down a turn, hold up a one-shot run (`claude -p`), fail loudly, or send anything the [privacy table](docs/claude-code-plugin.md#privacy-cost-and-limits) does not list.

## Guidelines

- Keep changes small and focused, and match the existing style: small modules, comments that explain why, zod for tool inputs.
- Add or update tests for any behaviour you change.
- Never log or store message bodies, tokens, webhook URLs or secrets. Log events go through `src/telemetry.ts`, which copies fields from an allowlist; `test/telemetry.test.ts` checks it.
- Migrations in `migrations/` are additive: add a new numbered file rather than editing an applied one.
- Keep `wrangler.jsonc` a self-host template with placeholder IDs. Optional Cloudflare features (Analytics Engine, rate limiting) must keep working when their binding is missing.
- Update the page in `docs/` that covers what you changed: a tool, a setting, a limit or an operator step. `docs/README.md` lists them. Keep `README.md` to the overview and quick start.
- Screenshots in `docs/images/` use sample data only: no real names, addresses, tokens or projects.

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
