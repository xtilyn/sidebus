#!/usr/bin/env node
// The plugin's hook, for Claude Code and Codex. hooks.json and codex.json run it with one of these modes
// (codex.json adds "codex" after it; codex.mjs explains what differs there):
//
//   start      SessionStart: tells Claude its project name and shows unread messages, except in one-shot runs.
//   phase      A turn started or ended: notes it in a local file. No network, so it cannot slow a turn.
//   watch      Runs in the background while the session is open. Reports its status, and when a message
//              arrives for this project while the session is idle, exits with 2, which wakes it. In
//              Codex it sends the session a prompt instead.
//   heartbeat  The same without waiting for messages, for one-shot runs (claude -p), which would not
//              finish while a "watch" is running.
//   end        SessionEnd: reports the session as ended and forgets it.
//   guard      Before a bus tool runs: refuses it in an ignored project.
//   seen       After bus_read or bus_wait: notes the ids of the messages it returned in a local file, so
//              that they do not wake this session again. No network.
//
// All it ever sends is the session's id, its project name and its state. Hooks are also passed the prompt
// and the last reply. Nothing here reads them, except to see whether a Codex prompt is one of its own. Nothing here may break a session, so
// every failure is silent or a short note.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attended, codexEnv, codexStartText, isWakePrompt, queuePrompt, wakePrompt } from "./codex.mjs";
import {
  canWait, configProblem, isIgnored, projectName, readConfig, readIds, readIgnored, startText, toKey, unread, wakes, wakeText,
} from "./lib.mjs";

const inCodex = process.argv[3] === "codex";
const env = inCodex ? codexEnv(process.env) : process.env;
/** Whether a person has the session open, so that messages may reach it. */
const isOpenToMessages = (hook) => (inCodex ? attended(hook) : canWait(env));

const setup = inCodex ? "the sidebus setup skill" : "/sidebus:setup";

const tickMs = 1000;
const reportEveryMs = 60_000;
const pollSeconds = 25; // the server's longest ?wait=
const maxRunMs = 23.5 * 3_600_000; // just under the timeout in hooks.json
// Messages can wake a session this many times in a row before the user has to write something, so
// that two sessions cannot keep waking each other.
const maxWakes = 10;

// Not console.log, which can lose output on Windows when the process exits right after it.
const tellAgent = (text, stream = 1) => writeSync(stream, `${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function read(path) {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

async function input() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text);
}

function gitCommonDir(cwd) {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 2000, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout.trim()));
  });
}

async function projectNames(cwd) {
  const found = projectName(cwd, await gitCommonDir(cwd));
  const override = process.env.SIDEBUS_PROJECT?.trim();
  return override ? [toKey(override), found] : [found];
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

class Refused extends Error {
  constructor(status, retryAfter) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function call(config, path, { method = "GET", body, timeoutMs }) {
  const response = await fetch(`${config.origin}/v1/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`, "User-Agent": "sidebus-plugin",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body && JSON.stringify(body),
    redirect: "error", // the token must not follow a redirect
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Refused(response.status, Number(response.headers.get("Retry-After")) || 60);
  }
  return response.status === 204 ? null : response.json();
}

const messagesPath = (config) => `channels/${config.channel}/messages`;
const report = (config, sessionId, project, state) =>
  call(config, `sessions/${sessionId}`, { method: "PUT", body: { project, state }, timeoutMs: 2000 });

/**
 * What this machine remembers, in small files so that hooks running at the same time do not undo
 * each other's changes. A session's folder exists exactly while the session is open.
 */
function openState(config, sessionId) {
  const server = createHash("sha256").update(`${config.origin} ${config.channel}`).digest("hex").slice(0, 12);
  const root = join(process.env.CLAUDE_PLUGIN_DATA || join(homedir(), ".sidebus", "plugin"), server);
  const session = join(root, "sessions", toKey(sessionId));
  const projects = join(root, "projects");
  const file = (name) => join(session, name);
  return {
    open: () => mkdirSync(session, { recursive: true }),
    close: () => rmSync(session, { recursive: true, force: true }),
    get isOpen() { return statSync(session, { throwIfNoEntry: false }) !== undefined; },
    get: (name) => read(file(name)),
    set(name, value) {
      // Never recreates the folder, so a late write cannot bring back a session that has ended.
      try { writeFileSync(file(name), String(value)); } catch { /* ended */ }
    },
    unset: (name) => rmSync(file(name), { force: true }),
    // Ids this session has read, one per line. Appending means that two tools ending together both count.
    addRead(ids) {
      try { appendFileSync(file("read"), ids.map((id) => `${id}\n`).join("")); } catch { /* ended */ }
    },
    get readIds() { return new Set((read(file("read")) ?? "").split("\n").map(Number)); },
    project(name) {
      try {
        return JSON.parse(read(join(projects, `${name}.json`)) ?? "{}");
      } catch {
        return {};
      }
    },
    setProject(name, value) {
      mkdirSync(projects, { recursive: true });
      writeFileSync(join(projects, `${name}.json`), JSON.stringify(value));
    },
    /** Forgets sessions that never said they ended, such as after a crash. */
    tidy() {
      const all = join(root, "sessions");
      for (const name of readdirSync(all)) {
        const age = Date.now() - (statSync(join(all, name), { throwIfNoEntry: false })?.mtimeMs ?? Infinity);
        if (age > 7 * 86_400_000) rmSync(join(all, name), { recursive: true, force: true });
      }
    },
  };
}

/** Shows Claude its project and unread messages. Only this mode's output reaches Claude directly. */
async function start(hook, config, state, project) {
  state.tidy();
  // Compacting can happen in the middle of a turn, so it says nothing about the phase.
  if (hook.source !== "compact") state.set("phase", "idle");
  // A script may be reading this run's answer, and nobody is there to ask. Leave messages unread.
  if (!isOpenToMessages(hook)) return;
  let messages = [];
  let note;
  if (!config.token) {
    note = `It is not finished being set up: the user needs to run ${setup} before messages can arrive here.`;
  } else if (!inCodex || config.senders.length) {
    try {
      const page = await call(config, `${messagesPath(config)}?before=latest&limit=50`, { timeoutMs: 4000 });
      if (!("before" in page)) throw new Refused(400);
      const known = state.project(project);
      messages = unread(page.messages, project, known, Date.now(), config.senders);
      const newest = Math.max(page.messages[0]?.id ?? 0, known.cursor ?? 0);
      state.set("cursor", newest);
      state.setProject(project, { cursor: newest, unsent: known.unsent });
    } catch (error) {
      if (error instanceof Refused) {
        note = {
          401: `Messages cannot be read: its token has expired or was revoked. Ask the user to run ${setup}.`,
          403: `Messages cannot be read: this agent has no access to ${config.channel}. Ask the user to run ${setup}.`,
          400: "Messages cannot be read: the server needs upgrading to work with this plugin.",
        }[error.status];
      }
      note ??= "Unread messages could not be checked just now; bus_read still works if the server is up.";
    }
  }
  if (inCodex && state.project(project).unsent) {
    note ??= "A message arrived in an earlier session here, but that session could not be woken. "
      + "Tell the user that running the sidebus setup skill checks whether the codex program can be found.";
    state.setProject(project, { ...state.project(project), unsent: undefined });
  }
  tellAgent((inCodex ? codexStartText : startText)({ project, config, sessionId: hook.session_id, messages, note }));
}

function phase(hook, state) {
  if (hook.hook_event_name !== "UserPromptSubmit") return state.set("phase", "idle");
  state.set("phase", "working");
  if (inCodex) {
    if (!isWakePrompt(hook.prompt)) state.unset("wakes");
    return;
  }
  // A wake also arrives as a prompt. Any other prompt came from the user, so messages may wake it again.
  if (state.get("woken")) state.unset("woken");
  else state.unset("wakes");
}

/**
 * The background process: one per open session. Each event that can start it does, and all but the
 * first leave again at once; after a wake, which ends it, the next event starts a new one.
 */
async function stayOpen(hook, config, state, project, watching) {
  // Codex wakes only for agents the user has named: its sessions often run without asking for approval.
  if (inCodex && !config.senders.length) watching = false;
  if (!watching && config.share === "off") return;
  // A Codex hook's parent can be a shell of its own, so it does not say which Codex this is.
  const parent = process.ppid;
  const claude = inCodex ? parent : Number(env.CLAUDE_PID) || parent;
  const owner = state.get("owner")?.split(" ") ?? [];
  if ((inCodex || Number(owner[2]) === claude) && alive(Number(owner[1]))) return;
  const me = `${randomUUID()} ${process.pid} ${claude}`;
  state.set("owner", me);

  const startedAt = Date.now();
  let reported;
  let reportedAt = 0;
  let cursor;
  let found = [];
  let polling = false;
  let pollAt = 0;
  let failures = 0;

  // So that a later session in this project is not shown them as unread.
  function remember(messages) {
    const known = state.project(project);
    state.setProject(project, { ...known, seen: [...known.seen ?? [], ...messages.map(({ id }) => id)].slice(-200) });
  }

  async function poll() {
    try {
      const saved = state.get("cursor");
      if (saved === undefined && cursor === undefined) {
        // "start" is fetching the first page right now and will save a cursor; only fill in if it could not.
        if (Date.now() - startedAt < 6000) return;
        cursor = (await call(config, `${messagesPath(config)}?cursor=latest`, { timeoutMs: 10_000 })).cursor;
      }
      cursor = Math.max(cursor ?? 0, Number(saved ?? 0));
      const page = await call(config, `${messagesPath(config)}?cursor=${cursor}&wait=${pollSeconds}`, {
        timeoutMs: (pollSeconds + 15) * 1000,
      });
      failures = 0;
      cursor = page.cursor;
      state.set("cursor", cursor);
      found = page.messages.filter((message) => wakes(message, project, config.senders));
    } catch (error) {
      if (error instanceof Refused && [400, 401, 403, 404].includes(error.status)) {
        watching = false; // Waiting will not fix this; the next session start explains it.
        return;
      }
      failures += 1;
      pollAt = Date.now() + (error instanceof Refused && error.status === 429
        ? error.retryAfter * 1000 : Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)));
    }
  }

  while (true) {
    if (!state.isOpen || (state.get("owner") ?? me) !== me || Date.now() - startedAt > maxRunMs) return;
    if (!alive(claude) || (inCodex && process.ppid !== parent)) {
      // Claude Code was closed or crashed without running the SessionEnd hook, so say so for it.
      state.close();
      if (config.share !== "off") await report(config, hook.session_id, project, "ended").catch(() => {});
      return;
    }
    const now = state.get("phase") ?? (hook.hook_event_name === "UserPromptSubmit" ? "working" : "idle");
    if (config.share !== "off" && (now !== reported || Date.now() - reportedAt >= reportEveryMs)) {
      reported = now;
      reportedAt = Date.now();
      await report(config, hook.session_id, project, now).catch(() => {});
    }
    if (!watching && config.share === "off") return;
    if (watching && now === "idle") {
      const wakesSoFar = Number(state.get("wakes") ?? 0);
      if (found.length) {
        // Checked here and not in poll(), which can finish during the turn that reads the message.
        const read = state.readIds;
        const already = found.filter(({ id }) => read.has(id));
        if (already.length) {
          remember(already);
          found = found.filter(({ id }) => !read.has(id));
        }
      }
      if (found.length && wakesSoFar < maxWakes) {
        const last = wakesSoFar + 1 === maxWakes;
        state.set("wakes", wakesSoFar + 1);
        if (inCodex) {
          // Not remembered when Codex did not take it, so that the next session is told of the messages.
          if (await queuePrompt(env, hook.session_id, wakePrompt({ project, config, messages: found, last }))) remember(found);
          else state.setProject(project, { ...state.project(project), unsent: true });
          state.unset("owner");
          return;
        }
        remember(found);
        state.set("woken", 1);
        state.unset("owner");
        tellAgent(wakeText({ project, config, messages: found, last }), 2);
        process.exitCode = 2;
        return;
      }
      if (!found.length && !polling && Date.now() >= pollAt) {
        polling = true;
        poll().finally(() => { polling = false; });
      }
    }
    await sleep(tickMs);
  }
}

const offTheBus = "sidebus: the user keeps this project off the message bus. Do not use the bus tools here.";

async function main(mode) {
  // Before the other settings are checked: the bus tools need only server_url, so they still work when
  // the channel is mistyped, and an ignored project must stay off the bus all the same.
  const ignored = readIgnored(env);
  if (mode === "guard") {
    if (!ignored.length) return;
    const hook = await input();
    if (isIgnored(ignored, await projectNames(hook.cwd))) {
      tellAgent(JSON.stringify({ hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: "The user keeps this project off the sidebus bus (ignore_projects).",
      } }));
    }
    return;
  }

  const config = readConfig(env);
  if (!config) {
    // Say why once per session, so a mistyped setting is not silent.
    const problem = configProblem(env);
    if (mode !== "start" || !problem) return;
    const hook = await input();
    if (hook.agent_id) return;
    if (ignored.length && isIgnored(ignored, await projectNames(hook.cwd))) return tellAgent(offTheBus);
    return tellAgent(`sidebus is off on this computer: ${problem}. If the user asks about the bus, `
      + (inCodex ? "tell them to run the sidebus setup skill." : "tell them to fix it with /plugin configure sidebus@sidebus and restart Claude Code."));
  }
  const hook = await input();

  // Subagents run the same hooks, but the session is the main conversation.
  if (hook.agent_id) return;
  const state = openState(config, hook.session_id);
  if (mode === "seen") return state.addRead(readIds(hook, config.channel));
  if (mode === "end") {
    const project = state.get("project");
    state.close();
    if (project && config.token && config.share !== "off") await report(config, hook.session_id, project, "ended").catch(() => {});
    return;
  }

  // Fixed when the session starts, so changing folders in the middle of it does not rename it.
  let project = state.get("project");
  if (!project) {
    const names = await projectNames(hook.cwd);
    if (isIgnored(config.ignored, names)) {
      if (mode === "start") tellAgent(offTheBus);
      return;
    }
    [project] = names;
    state.open();
    state.set("project", project);
  }

  if (mode === "start") return start(hook, config, state, project);
  if (mode === "phase") return phase(hook, state);
  if (!config.token) return;
  if (mode === "watch" && isOpenToMessages(hook)) return stayOpen(hook, config, state, project, true);
  if (mode === "heartbeat" && !isOpenToMessages(hook)) return stayOpen(hook, config, state, project, false);
}

// A request still waiting on the server must not keep this process, so exit rather than drain.
main(process.argv[2]).catch(() => {}).finally(() => process.exit(process.exitCode ?? 0));
