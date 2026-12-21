import * as api from "./api";
import { ApiError, type ChannelAccess } from "./api";
import { createComposer, everyone } from "./composer";
import { byId } from "./dom";
import { channelKey, showChannels, showSessions } from "./sidebar";
import { createTimeline } from "./timeline";

// Starts the page, holds its state and keeps it up to date. Everything stops while the tab is hidden.

const waitSeconds = 25;
// After new messages the next wait starts no sooner than this, so a busy channel cannot use up the
// agent's 30 waits a minute, which its other sessions share.
const pollGapSeconds = 3;
const sessionSeconds = 30;
const channelSeconds = 60;
const pageSize = 50;

/** The server's own pattern for names; anything else cannot be a label. */
const label = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const narrow = matchMedia("(max-width: 700px)");
const chat = byId("chat", HTMLElement);
const status = byId("status", HTMLElement);

const sleep = (seconds: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, seconds * 1000);
  signal.addEventListener("abort", done);
});

/** Runs a task over and over until the signal stops it. The task returns the seconds until its next turn. */
async function repeat(signal: AbortSignal, task: () => Promise<number>, failed?: (error: unknown, pause: number) => void) {
  let failures = 0;
  while (!signal.aborted) {
    let pause: number;
    try {
      pause = await task();
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      const answered = error instanceof ApiError ? error : null;
      // Signed out, here or elsewhere. Reloading clears the page and offers to sign in.
      if (answered?.status === 401) return location.reload();
      pause = answered?.status === 429 ? answered.retryAfterSeconds : Math.min(60, 2 ** ++failures);
      failed?.(error, pause);
    }
    await sleep(pause, signal);
  }
}

function showStatus(text: string, live = false) {
  if (status.textContent !== text) status.textContent = text;
  status.classList.toggle("live", live);
}

/** The newest message id seen in each channel, kept in this browser. */
function readPositions(workspaceId: string) {
  const name = `read:${workspaceId}`;
  const positions = new Map<string, number>();
  try {
    for (const [key, id] of Object.entries(JSON.parse(localStorage.getItem(name) ?? "{}"))) positions.set(key, Number(id));
  } catch { /* start again */ }
  return {
    get: (key: string) => positions.get(key),
    set(key: string, id: number) {
      if (positions.get(key) === id) return;
      positions.set(key, id);
      localStorage.setItem(name, JSON.stringify(Object.fromEntries(positions)));
    },
  };
}

/**
 * Reloads this tab when another one has signed in as a different agent. The cookie is shared, so
 * this tab would otherwise show one agent and post as the other.
 */
function watchIdentity(identity: string): () => boolean {
  localStorage.setItem("signed-in", identity);
  const changed = () => {
    if (localStorage.getItem("signed-in") === identity) return false;
    location.reload();
    return true;
  };
  addEventListener("storage", changed);
  // Back can bring up a page that was frozen before the change.
  addEventListener("pageshow", changed);
  return changed;
}

function start({ workspaceId, agentId: me }: api.Identity) {
  const identityChanged = watchIdentity(`${workspaceId}/${me}`);
  const positions = readPositions(workspaceId);
  const unread = new Map<string, number>();
  let channels: ChannelAccess[] = [];
  let projects: string[] = [];
  // cursor is the newest message received, or null until the first page has loaded. older is the
  // cursor of the next older page, or null when there is none.
  let open: { ref: ChannelAccess; key: string; cursor: number | null; older: number | null } | null = null;
  let background: AbortController | null = null;
  let feed: AbortController | null = null;

  const timeline = createTimeline({
    me,
    canReply: () => open?.ref.access === "write",
    reply: (message) => composer.reply(message),
    async loadOlder() {
      const asked = open;
      if (!asked || asked.older === null) return false;
      const page = await api.before(asked.ref, asked.older, pageSize);
      if (asked !== open) return false;
      asked.older = page.before;
      timeline.addOlder(page.messages);
      return true;
    },
    async find(id) {
      if (!open) return null;
      const [message] = (await api.before(open.ref, id + 1, 1)).messages;
      return message?.id === id ? message : null;
    },
  });

  const composer = createComposer(me, async (key, { text, to, replyTo }) => {
    const ref = channels.find((each) => channelKey(each) === key);
    if (!ref) throw new Error("This channel is gone.");
    try {
      const message = await api.post(ref, {
        body: text, from: label.test(me) ? me : undefined, to: to === everyone ? undefined : to, replyTo: replyTo?.id,
      });
      if (open?.key === key) timeline.addNew([message], true);
    } catch (error) {
      if (!(error instanceof ApiError)) throw new Error("Couldn't send. Your message is still here. Press enter to try again.");
      if (error.status === 401) throw new Error("You are signed out. Copy your message, then reload the page.");
      if (error.status === 429) throw new Error(`Too many requests. Try again in ${error.retryAfterSeconds} seconds.`);
      throw new Error(`Couldn't send: ${error.message}`);
    }
  });

  function drawChannels() {
    showChannels(channels, unread, open?.key ?? null);
    const total = [...unread.values()].reduce((sum, count) => sum + count, 0);
    document.title = `${total ? `(${total}) ` : ""}${open ? `#${open.ref.channel} - ` : ""}sidebus`;
  }

  const offerProjects = () => composer.offer([...projects, ...timeline.projects()]);

  function markRead(key: string, id: number) {
    positions.set(key, id);
    if (unread.delete(key)) drawChannels();
  }

  /** Loads the open channel once, then waits for its new messages. */
  function follow() {
    feed?.abort();
    const asked = open;
    if (!asked || document.hidden) return;
    const { signal } = feed = new AbortController();
    void repeat(signal, async () => {
      if (asked.cursor === null) {
        const page = await api.before(asked.ref, "latest", pageSize, signal);
        // An empty channel may have had messages that were deleted since, so ask where it is.
        const cursor = page.messages[0]?.id ?? (await api.after(asked.ref, "latest", 0, signal)).cursor;
        if (signal.aborted) return 0;
        Object.assign(asked, { cursor, older: page.before });
        markRead(asked.key, cursor);
        showStatus("live", true);
        void timeline.open(page.messages);
        offerProjects();
        return 0;
      }
      const began = Date.now();
      const page = await api.after(asked.ref, asked.cursor, waitSeconds, signal);
      if (signal.aborted) return 0;
      showStatus("live", true);
      asked.cursor = page.cursor;
      markRead(asked.key, page.cursor);
      if (!page.messages.length) return 0;
      timeline.addNew(page.messages);
      offerProjects();
      // A full page means there are more, and reading those is not a wait.
      return page.messages.length === pageSize ? 0 : Math.max(0, pollGapSeconds - (Date.now() - began) / 1000);
    }, (error, pause) => {
      if (error instanceof ApiError && error.status === 403) {
        feed?.abort();
        timeline.reset();
        timeline.say("You no longer have access to this channel.");
        showStatus("no access");
      } else if (error instanceof ApiError && error.status === 429) {
        showStatus(`too many requests, trying again in ${pause}s`);
      } else showStatus("reconnecting");
    });
  }

  /** Opens the channel named in the address, so that Back, reload and bookmarks work. */
  function route() {
    const key = location.hash.slice(2);
    const ref = channels.find((each) => channelKey(each) === key);
    if (!ref && !narrow.matches && channels[0]) return location.replace(`#/${channelKey(channels[0])}`);
    if (open && ref && open.key === key) return;
    feed?.abort();
    open = ref ? { ref, key, cursor: null, older: null } : null;
    chat.classList.toggle("open", open !== null);
    timeline.reset();
    drawChannels();
    if (!open) return;
    byId("channel-name", HTMLElement).textContent = open.ref.channel;
    composer.open(key, open.ref.access === "write");
    showStatus("loading");
    follow();
    // Opening a channel on a phone must not bring up the keyboard.
    if (!narrow.matches && open.ref.access === "write") byId("message", HTMLTextAreaElement).focus();
  }

  async function refreshChannels(signal: AbortSignal) {
    channels = await api.channels(signal);
    if (!open || !channels.some((ref) => channelKey(ref) === open?.key)) route();
    drawChannels();
    for (const ref of channels) {
      const key = channelKey(ref);
      if (key === open?.key) continue;
      const position = positions.get(key);
      // A channel this browser sees for the first time starts as read.
      if (position === undefined) {
        positions.set(key, (await api.after(ref, "latest", 0, signal)).cursor);
        continue;
      }
      const { messages } = await api.after(ref, position, 0, signal);
      // It may have been opened, and so read, while this was loading.
      if (key !== open?.key && positions.get(key) === position) unread.set(key, messages.length);
    }
    drawChannels();
    return channelSeconds;
  }

  async function refreshSessions(signal: AbortSignal) {
    const sessions = await api.sessions(signal);
    projects = sessions.map(({ project }) => project);
    showSessions(sessions);
    offerProjects();
    return sessionSeconds;
  }

  function resume() {
    background?.abort();
    feed?.abort();
    if (document.hidden || identityChanged()) return;
    const { signal } = background = new AbortController();
    void repeat(signal, () => refreshChannels(signal));
    void repeat(signal, () => refreshSessions(signal));
    follow();
  }

  byId("me", HTMLElement).textContent = me;
  chat.hidden = false;
  addEventListener("hashchange", route);
  narrow.addEventListener("change", route);
  document.addEventListener("visibilitychange", resume);
  resume();
}

async function offerSignIn() {
  // Servers that publish terms show them here too, because signing in can create an account.
  const terms = await fetch("/terms").catch(() => null);
  byId("legal", HTMLElement).hidden = !terms?.ok;
  byId("sign-in", HTMLElement).hidden = false;
}

const starting = new AbortController();
const loading = byId("loading", HTMLElement);
void repeat(starting.signal, async () => {
  try {
    const identity = await api.whoami();
    start(identity);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    await offerSignIn();
  }
  loading.hidden = true;
  starting.abort();
  return 0;
}, () => { loading.textContent = "Can't reach the server. Trying again."; });
