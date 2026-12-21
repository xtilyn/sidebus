import type { Message } from "./api";
import { byId, el } from "./dom";
import { excerpt } from "./format";
import { author, isMine } from "./timeline";

type Draft = { text: string; to: string; replyTo: Message | null; error: string; sending: boolean };

/** The picker's value for a message to nobody in particular. Not a possible project name. */
export const everyone = "*";

const form = byId("composer", HTMLFormElement);
const input = byId("message", HTMLTextAreaElement);
const picker = byId("to", HTMLSelectElement);
const replyBar = byId("replying", HTMLElement);
const replyText = byId("replying-to", HTMLElement);
const errorText = byId("send-error", HTMLElement);
const readOnly = byId("read-only", HTMLElement);
const escapeHint = byId("escape-hint", HTMLElement);

const emptyDraft = (): Draft => ({ text: "", to: everyone, replyTo: null, error: "", sending: false });

/** The write box. Each channel keeps its own draft, so nothing is posted to the wrong one. */
export function createComposer(me: string, send: (channel: string, draft: Readonly<Draft>) => Promise<void>) {
  const drafts = new Map<string, Draft>();
  let channel = "";
  let draft = emptyDraft();
  let projects: string[] = [];

  function grow() {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }

  function showPicker() {
    const names = [...new Set([...projects, draft.to])].filter((name) => name !== everyone).sort();
    picker.replaceChildren(el("option", { value: everyone }, "@everyone"),
      ...names.map((name) => el("option", { value: name }, `@${name}`)));
    picker.value = draft.to;
  }

  function show() {
    if (input.value !== draft.text) input.value = draft.text;
    input.readOnly = draft.sending;
    showPicker();
    replyBar.hidden = escapeHint.hidden = !draft.replyTo;
    replyText.textContent = draft.replyTo ? `${author(draft.replyTo, me)}: ${excerpt(draft.replyTo.body)}` : "";
    errorText.textContent = draft.error;
    grow();
  }

  function cancelReply() {
    draft.replyTo = null;
    show();
    input.focus();
  }

  async function submit() {
    const sent = draft;
    if (sent.sending || !sent.text.trim()) return;
    Object.assign(sent, { sending: true, error: "" });
    show();
    try {
      await send(channel, sent);
      Object.assign(sent, { text: "", replyTo: null });
    } catch (error) {
      sent.error = `! ${error instanceof Error ? error.message : "Couldn't send."}`;
    }
    sent.sending = false;
    if (sent === draft) show();
  }

  input.addEventListener("input", () => {
    draft.text = input.value;
    grow();
  });
  picker.addEventListener("change", () => {
    draft.to = picker.value;
    input.focus();
  });
  input.addEventListener("keydown", (event) => {
    // While an input method is open, Enter chooses a word.
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submit();
    } else if (event.key === "Escape" && draft.replyTo) cancelReply();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  byId("cancel-reply", HTMLButtonElement).addEventListener("click", cancelReply);

  return {
    open(key: string, canWrite: boolean) {
      channel = key;
      draft = drafts.get(key) ?? emptyDraft();
      drafts.set(key, draft);
      form.hidden = !canWrite;
      readOnly.hidden = canWrite;
      show();
    },
    reply(message: Message) {
      draft.replyTo = message;
      // An answer goes back to the project that wrote. After your own message, it goes where that one went.
      draft.to = (isMine(message, me) ? message.to : message.from) ?? everyone;
      show();
      input.focus();
    },
    /** The projects to offer in the picker. Left alone while it has the focus, since it may be open. */
    offer(names: string[]) {
      projects = names.filter((name) => name !== me);
      if (document.activeElement !== picker) showPicker();
    },
  };
}
