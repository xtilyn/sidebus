import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, test, vi } from "vitest";
import { type ChannelDO, waitForMessage } from "../src/channel";

const channels = (env as { CHANNEL: DurableObjectNamespace<ChannelDO> }).CHANNEL;

test("stores ordered messages and catches up from a cursor", async () => {
  const channel = channels.getByName("ordered");
  const first = await channel.append("first-agent", "first message");
  const second = await channel.append("second-agent", "second message");

  expect(await channel.read(0)).toEqual({ messages: [first, second], cursor: second.id });
  expect(await waitForMessage(channel, first.id, 1000)).toBe("message");
  expect(await channel.read(first.id)).toEqual({ messages: [second], cursor: second.id });
  expect(await channels.getByName("other").read(0)).toEqual({ messages: [], cursor: 0 });
});

test("wakes a parked socket after the channel object hibernates", async () => {
  const channel = channels.getByName("hibernate");
  const initial = await channel.append("first-agent", "initial");
  const response = await channel.fetch(`https://channel/wait?cursor=${initial.id}`, {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket;
  if (!socket) throw new Error("Expected a parked WebSocket");
  const woke = new Promise((resolve) => {
    socket.addEventListener("message", (event) => resolve(event.data), { once: true });
  });
  socket.accept();
  await evictDurableObject(channel);
  const posted = await channel.append("second-agent", "wake");
  expect(await woke).toBe("ready");
  expect(await channel.read(initial.id)).toEqual({ messages: [posted], cursor: posted.id });
});

test("a wait can expire without advancing the cursor", async () => {
  const channel = channels.getByName("timeout");
  expect(await waitForMessage(channel, 0, 25)).toBe("timeout");
  expect(await channel.read(0)).toEqual({ messages: [], cursor: 0 });
});

test("a filtered read returns only the replies to one message", async () => {
  const channel = channels.getByName("replies");
  const question = await channel.append("asker", "is ttl still used?");
  const other = await channel.append("asker", "is expiresAt used?");
  const unrelated = await channel.append("third", "unrelated");
  const answer = await channel.append("answerer", "yes, twice", undefined, { replyTo: question.id });
  await channel.append("answerer", "no", undefined, { replyTo: other.id });
  const more = await channel.append("answerer", "make that three", undefined, { replyTo: question.id });

  expect(answer).toMatchObject({ replyTo: question.id });
  expect(unrelated).not.toHaveProperty("replyTo");
  expect(await channel.read(0, { replyTo: question.id })).toEqual({ messages: [answer, more], cursor: more.id });
  expect(await channel.read(answer.id, { replyTo: question.id })).toEqual({ messages: [more], cursor: more.id });
  expect(await channel.read(0, { replyTo: unrelated.id })).toEqual({ messages: [], cursor: unrelated.id });
  expect((await channel.read(0)).messages).toHaveLength(6);
  expect((await channel.history(null, 1)).messages).toEqual([more]);

  const plan = await runInDurableObject(channel, (_, state) => state.storage.sql.exec<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT id FROM messages WHERE id > 1 AND replyTo = 1 ORDER BY id LIMIT 50",
  ).toArray().map(({ detail }) => detail).join());
  expect(plan).toContain("messages_by_reply");
});

test("a wait for a reply stays parked through other messages, also after hibernation", async () => {
  const channel = channels.getByName("reply-wait");
  const question = await channel.append("asker", "question");
  const parked = () => runInDurableObject(channel, (_, state) => state.getWebSockets().length);
  const wait = waitForMessage(channel, 0, 5000, undefined, { replyTo: question.id });
  await vi.waitFor(async () => expect(await parked()).toBe(1));

  await channel.append("third", "unrelated");
  await evictDurableObject(channel);
  const followUp = await channel.append("third", "still unrelated");
  await channel.append("third", "an answer to something else", undefined, { replyTo: followUp.id });
  expect(await parked()).toBe(1);

  const answer = await channel.append("answerer", "answer", undefined, { replyTo: question.id });
  expect(await wait).toBe("message");
  expect((await channel.read(0, { replyTo: question.id })).messages).toEqual([answer]);
  // Once the answer is there, a wait for it returns at once.
  expect(await waitForMessage(channel, 0, 1000, undefined, { replyTo: question.id })).toBe("message");
  expect(await waitForMessage(channel, answer.id, 25, undefined, { replyTo: question.id })).toBe("timeout");
});

test("a reply must name a message the channel has had", async () => {
  const channel = channels.getByName("reply-unknown");
  const only = await channel.append("asker", "question");
  await runInDurableObject(channel, async (instance) => {
    for (const replyTo of [0, -1, 1.5, only.id + 1, Number.NaN]) {
      await expect(instance.append("answerer", "answer", undefined, { replyTo }), String(replyTo)).rejects.toThrow(RangeError);
    }
  });
  expect((await channel.read(0)).messages).toEqual([only]);
});
