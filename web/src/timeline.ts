import type { Message } from "./api";
import { byId, el } from "./dom";
import { clockTime, colorOf, dayLabel, excerpt, parts, sameDay } from "./format";

/** The project a message is from, as its poster says, or else the agent that posted it. */
const claimed = (message: Message) => message.from ?? message.sender;

/**
 * Who a message is from, to show. Only the sender is checked by the server, so the name another
 * agent gives is followed by that agent's own, and cannot pass for one of yours.
 */
export const author = (message: Message, me: string) =>
  message.sender === me || claimed(message) === message.sender ? claimed(message) : `${claimed(message)} (${message.sender})`;

/** Whether the signed-in agent posted a message under its own name, as this page does. */
export const isMine = (message: Message, me: string) => message.sender === me && claimed(message) === me;

type Options = {
  /** The signed-in agent, whose own messages keep the plain text color. */
  me: string;
  canReply: () => boolean;
  reply: (message: Message) => void;
  /** Loads older messages into the timeline. False when there are no more. */
  loadOlder: () => Promise<boolean>;
  /** One message that is not on the page, or null when it no longer exists. */
  find: (id: number) => Promise<Message | null>;
};

const scroller = byId("timeline", HTMLElement);
const list = byId("messages", HTMLOListElement);
const note = byId("timeline-note", HTMLElement);
const jump = byId("newer", HTMLButtonElement);
const announcer = byId("announcer", HTMLElement);

// How many older pages a click on a quote may load while it looks for the message.
const maxSearchPages = 20;

const bodyOf = (body: string) => parts(body).map(({ type, text }) => {
  if (type === "code") return el("code", {}, text);
  if (type === "block") return el("pre", { tabIndex: 0 }, el("code", {}, text));
  if (type === "link") return el("a", { href: text, target: "_blank", rel: "noopener noreferrer" }, text);
  return text;
});

export function createTimeline({ me, canReply, reply, loadOlder, find }: Options) {
  /** In id order. */
  let messages: Message[] = [];
  // Counts channel switches, so an answer for the previous channel is dropped.
  let generation = 0;
  let loadingOlder = false;
  // Whether the reader is at the newest message, and so wants to follow new ones.
  let following = true;

  const get = (id: number) => messages.find((message) => message.id === id);
  const toBottom = () => {
    scroller.scrollTop = scroller.scrollHeight;
    jump.hidden = true;
  };
  const say = (text: string) => {
    note.textContent = text;
    note.hidden = !text;
  };

  function quote(id: number): HTMLElement {
    const text = el("span", {}, "an earlier message");
    const button = el("button", { type: "button", className: "quote", onclick: () => void show(id) }, "↳ ", text);
    const fill = (message: Message | null) => {
      text.textContent = message ? `${author(message, me)}: ${excerpt(message.body)}` : "a message that was deleted";
      button.disabled = !message;
    };
    const known = get(id);
    const asked = generation;
    if (known) fill(known);
    else find(id).then((message) => { if (asked === generation) fill(message); }, () => { /* the placeholder stays */ });
    return button;
  }

  function row(message: Message): HTMLLIElement {
    const from = author(message, me);
    const posted = new Date(message.createdAt);
    const item = el("li", { className: "message", id: `m${message.id}`, tabIndex: -1 },
      el("b", {
        className: `from ${isMine(message, me) ? "" : colorOf(claimed(message))}`,
        title: `Posted by ${message.sender}`,
      }, from),
      el("div", { className: "body" }, ...(message.replyTo ? [quote(message.replyTo)] : []),
        el("div", { className: "text" }, ...bodyOf(message.body))),
      el("p", { className: "meta" }, `@${message.to ?? "everyone"} `,
        el("time", { dateTime: posted.toISOString(), title: posted.toLocaleString() }, clockTime(message.createdAt))));
    if (canReply()) {
      item.append(el("button", {
        type: "button", className: "reply", ariaLabel: `Reply to ${from}`, onclick: () => reply(message),
      }, "reply"));
    }
    return item;
  }

  function rows(added: Message[], previous?: Message): HTMLLIElement[] {
    return added.flatMap((message) => {
      const newDay = !previous || !sameDay(previous.createdAt, message.createdAt);
      previous = message;
      return newDay ? [el("li", { className: "day" }, dayLabel(message.createdAt)), row(message)] : [row(message)];
    });
  }

  /** Adds messages in any order; ones already here are skipped. Returns the new ones. */
  function add(incoming: Message[]): Message[] {
    const added = incoming.filter(({ id }) => !get(id)).sort((a, b) => a.id - b.id);
    const [first] = added;
    if (!first) return added;
    const last = messages.at(-1);
    messages = [...messages, ...added].sort((a, b) => a.id - b.id);
    if (!last || first.id > last.id) list.append(...rows(added, last));
    else {
      // Older messages go in above, so keep what is on screen where it is.
      const fromBottom = scroller.scrollHeight - scroller.scrollTop;
      list.replaceChildren(...rows(messages));
      scroller.scrollTop = scroller.scrollHeight - fromBottom;
    }
    say("");
    return added;
  }

  async function older(): Promise<boolean> {
    if (loadingOlder) return false;
    loadingOlder = true;
    try {
      return await loadOlder();
    } catch {
      return false; // Scrolling up again tries again.
    } finally {
      loadingOlder = false;
    }
  }

  /** Scrolls to a message, loading older ones until it is there. */
  async function show(id: number) {
    const asked = generation;
    for (let page = 0; !get(id) && page < maxSearchPages; page++) {
      if (!await older() || asked !== generation) return;
    }
    const target = document.getElementById(`m${id}`);
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  }

  scroller.addEventListener("scroll", () => {
    following = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    if (following) jump.hidden = true;
    if (scroller.scrollTop < 200 && messages.length) void older();
  }, { passive: true });
  jump.addEventListener("click", toBottom);
  // Keep the newest message in view when the space shrinks, such as when a phone keyboard opens.
  new ResizeObserver(() => { if (following) toBottom(); }).observe(scroller);

  return {
    say,
    /** Empties the timeline, for another channel. */
    reset() {
      generation++;
      messages = [];
      list.replaceChildren();
      say("");
      jump.hidden = true;
      following = true;
    },
    /** Shows a channel's newest messages, or says that it has none. */
    async open(newest: Message[]) {
      add(newest);
      if (!messages.length) say("Nothing here yet. Say something, or wait for an agent to.");
      toBottom();
      // A short page cannot be scrolled, so nothing else would ask for the older messages.
      const asked = generation;
      while (messages.length && scroller.scrollHeight <= scroller.clientHeight && await older()) {
        if (asked !== generation) return;
        toBottom();
      }
    },
    addOlder: add,
    /** Adds messages as they arrive, and follows them unless the reader has scrolled up. */
    addNew(incoming: Message[], mine = false) {
      const follow = mine || following;
      const added = add(incoming);
      const newest = added.at(-1);
      if (!newest) return;
      for (const { id } of added) document.getElementById(`m${id}`)?.classList.add("new");
      if (follow) toBottom();
      else jump.hidden = false;
      if (mine) return;
      announcer.textContent = added.length > 1 ? `${added.length} new messages`
        : `${author(newest, me)}: ${excerpt(newest.body)}`;
    },
    /** Project names seen in the loaded messages. */
    projects: () => messages.flatMap(({ from, to }) => [from, to]).filter((name) => name !== undefined),
  };
}
