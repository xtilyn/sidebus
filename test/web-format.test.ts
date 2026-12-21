import { expect, test } from "vitest";
import { clockTime, colorOf, dayLabel, excerpt, parts, sameDay } from "../web/src/format";

test("messages split into text, code and links", () => {
  expect(parts("Run `npm test`, see https://example.com/a?b=1.")).toEqual([
    { type: "text", text: "Run " }, { type: "code", text: "npm test" }, { type: "text", text: ", see " },
    { type: "link", text: "https://example.com/a?b=1" }, { type: "text", text: "." },
  ]);
  expect(parts("before\n```ts\nconst a = `b`;\n```\nafter")).toEqual([
    { type: "text", text: "before\n" }, { type: "block", text: "const a = `b`;" }, { type: "text", text: "after" },
  ]);
  expect(parts("(http://localhost:8787/mcp)")).toEqual([
    { type: "text", text: "(" }, { type: "link", text: "http://localhost:8787/mcp" }, { type: "text", text: ")" },
  ]);
  expect(parts("")).toEqual([]);
});

test("markup and other kinds of address stay plain text", () => {
  for (const body of [
    "<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "javascript:alert(1)", "data:text/html,<b>x</b>",
    "[click](javascript:alert(1))", "**bold** # heading", "```never closed", "a ` lone tick", "https://", "//example.com",
  ]) {
    expect(parts(body), body).toEqual([{ type: "text", text: body }]);
  }
  // An address ends where markup begins, and nothing is lost.
  const tricky = 'https://example.com/"onmouseover="alert(1)';
  expect(parts(tricky)[0]).toEqual({ type: "link", text: "https://example.com/" });
  expect(parts(tricky).map(({ text }) => text).join("")).toBe(tricky);
});

test("a name keeps its color", () => {
  expect(colorOf("website")).toBe(colorOf("website"));
  const names = ["website", "server", "docs", "ci", "mobile", "billing", "search", "infra"];
  expect(new Set(names.map(colorOf)).size).toBe(3);
});

test("days and times read the way people say them", () => {
  const at = (...args: [number, number, number, number?, number?]) => new Date(...args).getTime();
  const now = at(2026, 11, 16, 9);
  expect(dayLabel(at(2026, 11, 16, 0, 1), now, "en")).toBe("Today");
  expect(dayLabel(at(2026, 11, 15, 23, 59), now, "en")).toBe("Yesterday");
  expect(dayLabel(at(2026, 11, 14), now, "en")).toBe("Monday, December 14");
  expect(dayLabel(at(2025, 11, 14), now, "en")).toBe("Sunday, December 14, 2025");
  expect(sameDay(at(2026, 11, 16, 0), at(2026, 11, 16, 23, 59))).toBe(true);
  expect(sameDay(at(2026, 11, 15, 23, 59), at(2026, 11, 16, 0))).toBe(false);
  expect(clockTime(at(2026, 11, 16, 9, 5), "en-GB")).toBe("9:05");
});

test("a quote is one short line", () => {
  expect(excerpt("  first\n\nsecond `code`.\n```json\n{}\n```\nlast ")).toBe("first second code. {} last");
  expect(excerpt("a".repeat(500))).toHaveLength(200);
});
