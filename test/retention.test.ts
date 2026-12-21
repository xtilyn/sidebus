import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, test, vi } from "vitest";
import { type ChannelDO, channelStub, defaultRetentionDays, waitForMessage } from "../src/channel";
import { bindings, seed } from "./helpers";

const dayMs = 86_400_000;

afterEach(() => vi.restoreAllMocks());
type Stub = DurableObjectStub<ChannelDO>;

/** Makes a message look `days` old and the next retention check due now, then runs the alarm. */
async function ageAndPrune(stub: Stub, messageId: number, days: number, globalDays?: string) {
  await runInDurableObject(stub, (instance, state) => {
    state.storage.sql.exec("UPDATE messages SET createdAt = ? WHERE id = ?", Date.now() - days * dayMs, messageId);
    state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'nextPruneAt'", String(Date.now() - 1));
    if (globalDays !== undefined) {
      const self = instance as unknown as { env: object };
      self.env = { ...self.env, MESSAGE_RETENTION_DAYS: globalDays };
    }
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
}

async function channelWithRetention(workspace: string, retentionDays: number | null) {
  await seed(workspace, [
    "INSERT INTO agents (workspace_id, id) VALUES ('" + workspace + "', 'poster')",
    `INSERT INTO channels (workspace_id, project_id, channel_key, owner_id, retention_days)
     VALUES ('${workspace}', 'demo', 'log', 'poster', ${retentionDays ?? "NULL"})`,
  ]);
  const ref = { workspaceId: workspace, projectId: "demo", channelKey: "log" };
  return { stub: channelStub(bindings.CHANNEL, workspace, "demo", "log"), ref };
}

test("parses the global retention default", () => {
  expect(defaultRetentionDays(undefined)).toBeNull();
  expect(defaultRetentionDays("")).toBeNull();
  expect(defaultRetentionDays("0")).toBeNull();
  expect(defaultRetentionDays(" 30 ")).toBe(30);
  expect(defaultRetentionDays("1.5")).toBeNull();
  expect(defaultRetentionDays("-3")).toBeNull();
  expect(defaultRetentionDays("forever")).toBeNull();
});

test("keeps messages forever when no retention is configured", async () => {
  const { stub, ref } = await channelWithRetention("keep-all", null);
  const old = await stub.append("poster", "ancient", ref);
  await ageAndPrune(stub, old.id, 400);
  expect(await stub.read(0)).toMatchObject({ messages: [{ id: old.id, body: "ancient" }], cursor: old.id });
  expect((await stub.read(0)).missed).toBeUndefined();
  // With nothing to delete, checks stop until the next post.
  expect(await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'nextPruneAt'").toArray().length)).toBe(0);
});

test("a channel's retention deletes old messages and their queued webhooks, and flags readers who missed them", async () => {
  const { stub, ref } = await channelWithRetention("short", 1);
  await stub.subscribe(ref, "listener", "https://hooks.example/bus");
  const old = await stub.append("poster", "two days old", ref);
  const fresh = await stub.append("poster", "fresh", ref);
  await ageAndPrune(stub, old.id, 2);

  expect(await stub.read(0)).toEqual({ messages: [fresh], cursor: fresh.id, missed: true });
  expect(await stub.read(old.id)).toEqual({ messages: [fresh], cursor: fresh.id });
  expect(await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ messageId: number }>("SELECT messageId FROM deliveries").toArray()
      .map((row) => row.messageId))).not.toContain(old.id);

  // Ids are never reused after a delete, so existing cursors stay valid.
  const next = await stub.append("poster", "after", ref);
  expect(next.id).toBeGreaterThan(fresh.id);
  expect(await stub.read(fresh.id)).toEqual({ messages: [next], cursor: next.id });
});

test("the global default applies, and a channel set to 0 keeps everything", async () => {
  const unset = await channelWithRetention("global-default", null);
  const pruned = await unset.stub.append("poster", "old", unset.ref);
  await ageAndPrune(unset.stub, pruned.id, 3, "1");
  expect(await unset.stub.read(0)).toEqual({ messages: [], cursor: pruned.id, missed: true });

  const forever = await channelWithRetention("override-forever", 0);
  const kept = await forever.stub.append("poster", "old", forever.ref);
  await ageAndPrune(forever.stub, kept.id, 3, "1");
  expect(await forever.stub.read(0)).toMatchObject({ messages: [{ id: kept.id }], cursor: kept.id });
  expect((await forever.stub.read(0)).missed).toBeUndefined();
});

test("a reader of an emptied channel gets a cursor past the deleted messages, so its next wait parks", async () => {
  const { stub, ref } = await channelWithRetention("emptied", 1);
  const old = await stub.append("poster", "old", ref);
  await ageAndPrune(stub, old.id, 2);

  expect(await stub.read(0)).toEqual({ messages: [], cursor: old.id, missed: true });
  expect(await stub.latest()).toBe(old.id);
  expect(await stub.read(old.id)).toEqual({ messages: [], cursor: old.id });
  expect(await waitForMessage(stub, old.id, 200)).toBe("timeout");
});

test("replies work around deleted messages: an old question can be answered, and a new one reports nothing missed", async () => {
  const { stub, ref } = await channelWithRetention("pruned-replies", 1);
  const old = await stub.append("poster", "old question", ref);
  await ageAndPrune(stub, old.id, 2);

  const answer = await stub.append("poster", "late answer", ref, { replyTo: old.id });
  expect(await stub.read(0, { replyTo: old.id })).toEqual({ messages: [answer], cursor: answer.id });

  // Without the filter, cursor 0 is behind the deleted message and would end a wait at once.
  expect((await stub.read(0)).missed).toBe(true);
  const question = await stub.append("poster", "new question", ref);
  expect(await stub.read(0, { replyTo: question.id })).toEqual({ messages: [], cursor: question.id });
});

test("retention keeps running after an alarm fails, and a changed limit reaches an idle channel", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { stub, ref } = await channelWithRetention("flaky", 1);
  const old = await stub.append("poster", "old", ref);
  const nextPruneAt = () => runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'nextPruneAt'").toArray()[0]?.value);

  // D1 fails while the alarm looks up the channel's retention: the check is put off, not lost.
  let control: unknown;
  await runInDurableObject(stub, (instance, state) => {
    state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'nextPruneAt'", String(Date.now() - 1));
    const self = instance as unknown as { env: { CONTROL: unknown } };
    control = self.env.CONTROL;
    self.env = { ...self.env, CONTROL: { prepare: () => { throw new Error("D1 is down"); } } };
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(Number(await nextPruneAt())).toBeGreaterThan(Date.now());
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).not.toBeNull();
  await runInDurableObject(stub, (instance) => {
    const self = instance as unknown as { env: object };
    self.env = { ...self.env, CONTROL: control };
  });
  await ageAndPrune(stub, old.id, 2);
  expect(await stub.read(0)).toMatchObject({ messages: [], missed: true });

  // A post re-arms a lost alarm even though nextPruneAt is still set.
  await stub.append("poster", "new", ref);
  await runInDurableObject(stub, (_, state) => state.storage.deleteAlarm());
  await stub.append("poster", "newer", ref);
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).not.toBeNull();

  // A channel kept forever stops checking; bus_channel_update calls ensurePruneScheduled to start again.
  const idle = await channelWithRetention("idle", 0);
  const kept = await idle.stub.append("poster", "kept", idle.ref);
  await ageAndPrune(idle.stub, kept.id, 3);
  expect(await runInDurableObject(idle.stub, (_, state) =>
    state.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'nextPruneAt'").toArray().length)).toBe(0);
  await idle.stub.ensurePruneScheduled();
  expect(await runInDurableObject(idle.stub, async (_, state) => ({
    scheduled: state.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'nextPruneAt'").toArray().length,
    alarm: await state.storage.getAlarm(),
  }))).toMatchObject({ scheduled: 1, alarm: expect.any(Number) });
});
