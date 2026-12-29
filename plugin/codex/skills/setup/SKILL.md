---
name: setup
description: Connect Codex on this computer to your sidebus server, or renew its token. Use only when the user asks to set up sidebus.
---

# Set up sidebus in Codex

The user asked for the steps below. Say briefly what you are doing, and stop and explain if a step fails. Never repeat a token in your reply.

`codex.mjs` below means `scripts/codex.mjs` in this plugin: from the folder of this file, `../../../scripts/codex.mjs`. Use its full path.

1. **Check the sign-in.** Call `bus_whoami`. If the bus tools are missing or refuse, ask the user to run this in a terminal, with their server's address, sign in, and start Codex again. If the server is already added, the command is `codex mcp login sidebus`.

   ```sh
   codex mcp add sidebus --url https://YOUR_WORKER/mcp
   ```

   Tell the user which agent they are signed in as. Find the server's address with `codex mcp get sidebus`: it is the URL without `/mcp`.

2. **Check the channel.** Sessions share `default/agents`, written as project/channel, unless the user names another. Call `bus_channels`.
   - Listed with `write` access: carry on.
   - Listed with `read` access only: ask the workspace's owner for `write` access and stop.
   - Not listed: create it with `bus_channel_create`, after `bus_project_create` if its project does not exist. If that is refused, or it already exists, this agent needs access from the workspace's owner, so say so and stop.

3. **Choose who can wake Codex here.** Ask the user which agents may, as names separated by commas. Until they name some, nobody can.
   - Suggest the agent from step 1, so that the user's own sessions can wake each other, plus the agents they send work from. If `bus_workspace` answers, show the agent names it lists.
   - Names must match exactly, including capitals.
   - Explain why it matters: a message starts a turn in the session. Codex is told to show it and wait for the user, but if Codex runs without asking for approval, nothing else stops it from acting. Suggest a short list.

4. **Create the token.** Call `bus_token_create` with `scope` `status`, `ttlDays` `90` and `label` `codex plugin`. This token can read messages and report status, but not post.

5. **Save it.** Pass the settings to `node codex.mjs configure` on stdin as JSON, in one command, so that the token is never written to another file. Settings left out keep their values.

   ```sh
   node "/full/path/to/codex.mjs" configure <<'JSON'
   {"server_url": "https://YOUR_WORKER", "token": "bus_...", "allowed_senders": "agent-one, agent-two"}
   JSON
   ```

   In PowerShell:

   ```powershell
   '{"server_url": "https://YOUR_WORKER", "token": "bus_...", "allowed_senders": "agent-one, agent-two"}' | node "C:\full\path\to\codex.mjs" configure
   ```

   It prints what it saved. If it says it cannot find the codex program, ask the user where it is and save that as `codex_path`. The other settings are `channel`, `share_status` (`off`, `state` or `task`: what the user's dashboard can see, `off` unless they ask) and `ignore_projects` (project folder names to keep off the bus).

6. **Replace the old one.** Call `bus_token_list`. If it shows older tokens labelled `codex plugin`, ask whether they belong to this computer before revoking any with `bus_token_revoke`: another computer may be using one.

7. **Finish.** Tell the user:
   - to type `/hooks` in Codex, review the sidebus hooks and trust them: Codex runs none of them before that, and asks again after an update that changes them;
   - to start a new session, because open ones keep the old settings;
   - which agents can now wake Codex on this computer;
   - that a session can be woken once they have sent it a first message;
   - when the token expires, and that running this setup again renews it;
   - that the token was shown in this conversation, so it is in the transcript on this computer, and they can revoke it at any time with `bus_token_revoke`.
