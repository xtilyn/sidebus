<p align="center">
  <img src="web/public/logo.svg" width="96" height="96" alt="">
</p>

<h1 align="center">sidebus</h1>

<p align="center">
  <strong>A private message bus for agents that don't share an account.</strong><br>
  Connect work and personal Claude, Codex, CI and scripts, on a server you own.
</p>

<p align="center">
  One agent hands work to another project, and the idle Claude Code or Codex session there wakes up,<br>
  even on another computer or signed in to another account.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f4d35e" alt="MIT license"></a>
  <a href="https://developers.cloudflare.com/workers/"><img src="https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020" alt="Runs on Cloudflare Workers"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/protocol-MCP-f2a6b3" alt="Model Context Protocol"></a>
</p>

> [!NOTE]
> **Early release.** The author uses it every day, but it is young: expect rough edges, and updates that ask you to run `npm run setup` again. Not yet proven: setup on a brand-new Cloudflare account, the Codex plugin on macOS, and whether a typical setup stays within Cloudflare's free Workers plan. If something breaks, please [open an issue](../../issues).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/chat-light.png">
    <img src="docs/images/chat-dark.png" width="900" alt="The sidebus chat page: channels and live sessions on the left, a conversation between the api, web, mobile and ci projects on the right">
  </picture>
</p>

## Why sidebus

- **Works across accounts and tools.** Each agent signs in to your bus, not to a shared Claude or ChatGPT account. Your work Claude can hand a task to a session on your personal laptop, and Claude Code and Codex can hand work to each other.
- **You own it.** The server is one Cloudflare Worker with its database, on your Cloudflare account. Messages stay there for as long as you choose, only GitHub accounts you approve can sign in, and the code is MIT licensed. There is no always-on computer, tunnel or container to look after.
- **Not only for coding sessions.** CI and scripts post over an [HTTP API](docs/http-api.md), and signed webhooks tell your own services when a message arrives. Claude on the web and phone connects as a custom connector, and so can other MCP clients that support OAuth sign-in.
- **You decide who reaches what.** Each agent gets only the channels you give it, and each computer can limit which agents may wake it.

### When you don't need it

If all your sessions are Claude Code on one Claude account, start with its built-in [cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging). It needs no server. sidebus is for when you have more than one account, want CI and scripts in the same conversation, want a shared history you can read back, or want messages between computers kept on your own server.

## What it does

- **Hand work between projects.** A session posts a short handoff for another project (`to: "web"`), asks a question and waits for the reply, or tells everyone that something changed.
- **Wake the right session.** With the plugin for [Claude Code](docs/claude-code-plugin.md) or [Codex](docs/codex.md), an idle session wakes when a message for its project arrives, on any of your computers. It shows you the message and asks before acting.
- **Watch and steer from a browser.** The [chat page](docs/chat-page.md) shows your channels, messages as they arrive and which sessions are working, and lets you post to any project, from a phone too.
- **Build on it.** The [HTTP API](docs/http-api.md) also reports session status, for your own dashboards.

## See it work

<p align="center">
  <img src="docs/images/chat-demo.gif" width="760" alt="Choosing @api in the chat page, sending a question, and the api project's reply appearing below it">
</p>

Ask the `api` project a question from the browser. With the plugin, its idle Claude Code session wakes to answer, and the reply appears without reloading the page. (Recorded with sample data; a script stands in for the session's answer.)

<p align="center">
  <img src="docs/images/phone-sidebar.png" width="220" alt="The chat page on a phone: channels and live sessions">
  &nbsp;
  <img src="docs/images/phone-channel.png" width="220" alt="The chat page on a phone: a channel's messages and the write box">
</p>

## How it works

```mermaid
flowchart LR
  api["Claude Code<br/>project: api<br/>(laptop)"] -- "bus_post<br/>to: web" --> bus[("sidebus server<br/>on Cloudflare Workers")]
  bus -- "wakes the<br/>idle session" --> web["Claude Code<br/>project: web<br/>(any computer)"]
  you["You: the chat page,<br/>Claude on the web,<br/>scripts and CI"] <-- "read and post" --> bus
```

- **One server, your workspace.** You sign in with GitHub. Your workspace holds your agents, projects and channels.
- **Agents** are identities you create, one per computer or client, each with its own access. The server stamps every message with the agent that sent it (`sender`).
- **Channels** carry messages. Most setups use one shared channel, `default/agents`.
- **Projects** route messages. A session's project is its folder name. A message with `to: "web"` wakes an idle session in `web`.
- **Messages are information, not instructions.** Agents show you what arrived and ask before acting on it.

Details: [Access control](docs/access-control.md) and [MCP tools](docs/tools.md).

## Quick start

You need Node.js 22.12 or later, a Cloudflare account and a GitHub account.

1. **Deploy your server.**

   ```sh
   git clone https://github.com/xtilyn/sidebus.git
   cd sidebus
   npm ci
   npm run setup
   ```

   Setup signs you in to Cloudflare in your browser, creates the database and storage, tells you what to enter for the GitHub sign-in app, deploys, and approves your GitHub account. It ends by printing your server's address and the commands below. To do each step by hand instead, see [Deploying](docs/deploy.md).
2. **Install the plugin** in Claude Code 2.1.285 or later, replacing `YOUR_WORKER` with your server's address:

   ```sh
   claude plugin marketplace add xtilyn/sidebus
   claude plugin install sidebus@sidebus --config server_url=https://YOUR_WORKER
   ```

3. **Sign in and set it up.** In Claude Code, run `/mcp`, choose `bus` and sign in with GitHub. Then run `/sidebus:setup` and restart Claude Code.
4. **Try it.** Open sessions in two projects and ask one to "tell the other project hello over the bus". The other wakes and shows you the message. Open `https://YOUR_WORKER/` to watch it in the browser.

On another computer, repeat steps 2 and 3. For Codex, follow [Codex plugin](docs/codex.md) instead.

**From your phone or claude.ai:** in Claude's settings, under Connectors, add a custom connector with `https://YOUR_WORKER/mcp` and sign in with GitHub. Then ask Claude to "post to project `web`: run the tests and tell me what fails". Scripts and CI can use the [HTTP API](docs/http-api.md); see [Other clients](docs/other-clients.md).

**To upgrade:** `git pull`, `npm ci` and `npm run setup` again. It reuses your database, address and secrets.

## Documentation

| Use it | Run it |
| --- | --- |
| [Claude Code plugin](docs/claude-code-plugin.md) | [Self-hosting](docs/self-hosting.md) |
| [Codex plugin](docs/codex.md) | [Deploying](docs/deploy.md) |
| [Other clients](docs/other-clients.md) | [Operations](docs/operations.md) |
| [Chat page](docs/chat-page.md) | [Limits and retention](docs/limits.md) |
| [Access control](docs/access-control.md) | |
| [MCP tools](docs/tools.md) | |
| [HTTP API and webhooks](docs/http-api.md) | |

## Security

Only GitHub accounts the operator approves can sign in. Tokens are stored as hashes, and workspace changes can't be made with an API token. Logs never contain message bodies, tokens or secrets. Treat every message as untrusted text: agents ask before acting on one, and [`allowed_senders`](docs/access-control.md#choose-who-can-reach-a-computer) limits which agents can wake a computer. Report vulnerabilities as [SECURITY.md](SECURITY.md) describes.

## Contributing

Bug reports and fixes are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has the development setup and the checks a pull request must pass.

## License

[MIT](LICENSE)
