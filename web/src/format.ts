// Pure helpers, tested in test/web-format.test.ts.

export type Part = { type: "text" | "code" | "block" | "link"; text: string };

// A fenced block with the line break after it, inline code, or a web address. Nothing else in a
// message is special.
const special = /```(?:[\w+-]*\n)?([\s\S]*?)```\n?|`([^`\n]+)`|(https?:\/\/[^\s<>"`]+)/g;

/**
 * Splits a message into parts for the page to add as text. Messages are untrusted, so a part is
 * never markup: the caller decides the element, and a link is always http or https.
 */
export function parts(body: string): Part[] {
  const out: Part[] = [];
  const add = (type: Part["type"], text: string) => {
    const last = out.at(-1);
    if (type === "text" && last?.type === "text") last.text += text;
    else if (text) out.push({ type, text });
  };
  let end = 0;
  for (const match of body.matchAll(special)) {
    const [whole, block, code, link] = match;
    add("text", body.slice(end, match.index));
    end = match.index + whole.length;
    if (block !== undefined) add("block", block.replace(/\n$/, ""));
    else if (code !== undefined) add("code", code);
    else if (link !== undefined) {
      // Punctuation after an address belongs to the sentence around it.
      const address = link.replace(/[.,;:!?'")\]}]+$/, "");
      if (URL.canParse(address)) {
        add("link", address);
        add("text", link.slice(address.length));
      } else add("text", whole);
    }
  }
  add("text", body.slice(end));
  return out;
}

const colors = ["accent", "pop", "good"] as const;

/** The same name always gets the same color. */
export function colorOf(name: string): typeof colors[number] {
  // FNV-1a and a final mix. Simpler hashes put most short names in the same color.
  let hash = 0x811c9dc5;
  for (const char of name) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = (hash ^ (hash >>> 16)) >>> 0;
  return colors[hash % colors.length]!;
}

const dayStart = (time: number) => new Date(time).setHours(0, 0, 0, 0);

export const sameDay = (a: number, b: number) => dayStart(a) === dayStart(b);

export function dayLabel(time: number, now = Date.now(), locale?: string): string {
  // Rounded, because a day is 23 or 25 hours long when the clocks change.
  const days = Math.round((dayStart(now) - dayStart(time)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const year = new Date(time).getFullYear() === new Date(now).getFullYear() ? undefined : "numeric";
  return new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric", year }).format(time);
}

export const clockTime = (time: number, locale?: string) =>
  new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(time);

/** One line of a message, for a quote. */
export const excerpt = (body: string) =>
  parts(body).map(({ type, text }) => type === "block" ? `${text}\n` : text).join("").replace(/\s+/g, " ").trim().slice(0, 200);
