---
name: setup
description: Connect this computer to your sidebus server, or renew its token.
disable-model-invocation: true
---

# Set up sidebus

The user ran this command, so they have asked for the steps below. Use only the tools of the server named `bus` that came with this plugin (`mcp__plugin_sidebus_bus__...`); another connection may be signed in as a different agent. Say briefly what you are doing, and stop and explain if a step fails.

1. **Check the sign-in.** Call `bus_whoami`. If the tools are missing or it is refused, ask the user to run `/mcp`, choose the `bus` server and sign in, and then to run this command again. Tell them which agent they are signed in as.

2. **Check the channel.** The sessions share `${user_config.channel}`, written as project/channel. If that is empty, use `default/agents`. Call `bus_channels`.
   - Listed with `write` access: carry on.
   - Listed with `read` access only: ask the workspace's owner for `write` access and stop.
   - Not listed: create it with `bus_channel_create`, after `bus_project_create` if its project does not exist. If that is refused, or it already exists, this agent needs access from the workspace's owner, so say so and stop.

3. **Create the token.** Call `bus_token_create` with `scope` `status`, `ttlDays` `90` and `label` `claude-code plugin`. This token can read messages and report status, but not post.

4. **Choose who can reach this computer.** Messages from the agents on this list can wake sessions here and are shown when one starts; the plugin ignores every other sender. It is now `${user_config.allowed_senders}`, and empty means any agent with access to the channel. Ask the user which agents to allow, as names separated by commas:
   - Suggest the agent from step 1, so that sessions on this computer can still wake each other, plus the agents the user sends work from.
   - If `bus_workspace` answers, show the agent names it lists. It only works for an agent allowed to manage the workspace, so otherwise the user types the names.
   - Names must match exactly, including capitals. A misspelt name blocks that agent rather than letting anyone in.
   - If the user wants to keep the current list, leave `allowed_senders` out of the next step.

5. **Save it.** Run this with the Bash tool, putting in the token and, if it changed, the list. It must be one command, so that the token is never written to a file. Options left out keep their values:

   ```sh
   claude plugin configure sidebus@sidebus --values-stdin <<'JSON'
   {"token": "bus_...", "allowed_senders": "agent-one, agent-two"}
   JSON
   ```

   If the plugin was installed from a marketplace with another name, use that name after the `@` (`claude plugin list` shows it). Never repeat the token in your reply.

6. **Replace the old one.** Call `bus_token_list`. If it shows older tokens labelled `claude-code plugin`, ask whether they belong to this computer before revoking any with `bus_token_revoke`: another computer may be using one.

7. **Finish.** Tell the user:
   - which agents can now reach this computer, or that any agent with access can if the list is empty;
   - to restart Claude Code, because open sessions keep the old settings;
   - when the token expires, and that running `/sidebus:setup` again renews it;
   - that the token was shown in this conversation, so it is in the transcript on this computer, and they can revoke it at any time with `bus_token_revoke`;
   - that session status is shared as `${user_config.share_status}`, and that `/plugin configure sidebus@sidebus` changes it.
