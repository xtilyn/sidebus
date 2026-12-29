import { DurableObject } from "cloudflare:workers";
import type { HistoryPage, Labels, Message, MessageOptions, Page } from "./api-types";
import { canAccessChannel, channelRetentionDays, workspaceState } from "./control";
import { byteLength, type LimitName, limits, type RateLimitEnv, retryAfterSeconds, take } from "./limits";
import { type Event, record, recordError, since, type TelemetryEnv } from "./telemetry";

/** Which messages a read or a wait is for. Without a filter, all of them. */
export type MessageFilter = { replyTo?: number };
type MessageRow = {
  id: number; sender: string; body: string; createdAt: number; fromLabel: string | null; toLabel: string | null;
  replyTo: number | null;
};
// What a parked wait is for, kept on its socket so that it survives hibernation.
type Parked = { cursor: number } & MessageFilter;

export type ChannelRef = { workspaceId: string; projectId: string; channelKey: string };
export type SubscriptionInfo = { subscriptionId: string; url: string; createdAt: number };

type DueDelivery = {
  subscriptionId: string; attempts: number; url: string; secret: string; agentId: string;
  workspaceId: string; projectId: string; channelKey: string;
} & MessageRow;

/** What a caller is told when replyTo is past the newest message. */
export const unknownReply = "replyTo is not a message in this channel";

const pageSize = 50;
// Every column of a MessageRow, so a new one only has to be added here, in the constructor and in toMessage.
const messageFields = ["id", "sender", "body", "createdAt", "fromLabel", "toLabel", "replyTo"];
const messageColumns = messageFields.join(", ");
const deliveryBatch = 20;
const deliveryTimeoutMs = 10_000;
// Delay before each retry; a delivery is dropped after the last one fails.
const retryDelaysMs = [10_000, 30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000];
// How often a channel with messages checks for ones older than its retention limit.
const pruneIntervalMs = 3_600_000;
const dayMs = 86_400_000;

type ChannelEnv = TelemetryEnv & RateLimitEnv & {
  CONTROL: D1Database; MESSAGE_RETENTION_DAYS?: string; MAX_RETENTION_DAYS?: string;
};

/** Parses a number of days: a positive integer, or null when empty, 0 or invalid. */
function parseDays(name: string, value: string | undefined, fallback: string): number | null {
  const text = value?.trim() ?? "";
  if (text === "" || text === "0") return null;
  const days = Number(text);
  if (Number.isSafeInteger(days) && days > 0) return days;
  console.warn(`Ignoring ${name}=${JSON.stringify(value)}; ${fallback}`);
  return null;
}

/** Parses MESSAGE_RETENTION_DAYS: a positive integer number of days, or null to keep messages forever. */
export const defaultRetentionDays = (value: string | undefined) =>
  parseDays("MESSAGE_RETENTION_DAYS", value, "messages are kept forever");

/** Parses MAX_RETENTION_DAYS: the longest any channel may keep messages, or null for no ceiling. */
export const maxRetentionDays = (value: string | undefined) =>
  parseDays("MAX_RETENTION_DAYS", value, "channel retention has no ceiling");

/** The retention to apply in days (null keeps forever), after the MAX_RETENTION_DAYS ceiling. */
export function clampRetention(days: number | null, max: number | null): number | null {
  if (max === null) return days;
  return days === null ? max : Math.min(days, max);
}

const toMessage = ({ id, sender, body, createdAt, fromLabel, toLabel, replyTo }: MessageRow): Message => ({
  id, sender, body, createdAt,
  ...(fromLabel === null ? {} : { from: fromLabel }), ...(toLabel === null ? {} : { to: toLabel }),
  ...(replyTo === null ? {} : { replyTo }),
});

/**
 * Where a filtered read really starts. A reply always has a higher id than its question, so nothing
 * before the question can match, and messages deleted before it were not missed.
 */
const startOf = (cursor: number, { replyTo }: MessageFilter) => Math.max(cursor, replyTo ?? 0);

export function channelStub(
  namespace: DurableObjectNamespace<ChannelDO>, workspaceId: string, project: string, channel: string,
) {
  return namespace.get(namespace.idFromName(`${workspaceId}:${project}:${channel}`));
}

function hex(bytes: ArrayBuffer | Uint8Array) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Signs `${timestamp}.${body}` so receivers can reject forged or replayed deliveries. */
export async function signWebhook(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return `v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)))}`;
}

export class ChannelDO extends DurableObject<ChannelEnv> {
  constructor(ctx: DurableObjectState, env: ChannelEnv) {
    super(ctx, env);
    this.createTables();
  }

  private createTables() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        body TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY NOT NULL,
        workspaceId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        channelKey TEXT NOT NULL,
        agentId TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        subscriptionId TEXT NOT NULL,
        messageId INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        nextAt INTEGER NOT NULL,
        PRIMARY KEY (subscriptionId, messageId)
      );
      CREATE INDEX IF NOT EXISTS messages_by_time ON messages (createdAt);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `);
    // Channels made before these columns existed already have a messages table without them.
    const columns = new Set(this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(messages)")
      .toArray().map(({ name }) => name));
    for (const [column, type] of [["fromLabel", "TEXT"], ["toLabel", "TEXT"], ["replyTo", "INTEGER"]]) {
      if (!columns.has(column)) this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN ${column} ${type}`);
    }
    // Only replies are indexed, so other messages cost nothing extra to store.
    this.ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS messages_by_reply ON messages (replyTo) WHERE replyTo IS NOT NULL",
    );
  }

  private getMeta(key: string): string | null {
    return this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)
      .toArray()[0]?.value ?? null;
  }

  private setMeta(key: string, value: string | null) {
    if (value === null) this.ctx.storage.sql.exec("DELETE FROM meta WHERE key = ?", key);
    else this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }

  /**
   * Pass the channel so its per-channel retention override in D1 can be found; without it, the
   * MESSAGE_RETENTION_DAYS default applies.
   */
  async append(sender: string, body: string, channel?: ChannelRef, options: MessageOptions = {}): Promise<Message> {
    // Callers check first and answer with their own error; this is the last line of defence.
    if (byteLength(body) > limits.messageBytes) throw new RangeError("Message body is too large");
    const { from, to, replyTo } = options;
    if (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo > 0 && replyTo <= this.newestId())) {
      throw new RangeError(unknownReply);
    }
    const now = Date.now();
    if (channel && this.getMeta("channel") === null) this.setMeta("channel", JSON.stringify(channel));
    const message = toMessage(this.ctx.storage.sql.exec<MessageRow>(`
      INSERT INTO messages (sender, body, createdAt, fromLabel, toLabel, replyTo) VALUES (?, ?, ?, ?, ?, ?)
      RETURNING ${messageColumns}
    `, sender, body, now, from ?? null, to ?? null, replyTo ?? null).one());
    // Queue webhook deliveries in the same write as the message, so a crash cannot lose them.
    const queued = this.ctx.storage.sql.exec(`
      INSERT INTO deliveries (subscriptionId, messageId, nextAt)
      SELECT id, ?, ? FROM subscriptions WHERE agentId != ?
    `, message.id, now, sender).rowsWritten;
    if (queued > 0) await this.scheduleAlarm(now);
    this.trim(message.id);
    await this.ensurePruneScheduled();
    await this.ctx.storage.sync();
    for (const socket of this.ctx.getWebSockets()) {
      const parked = socket.deserializeAttachment() as Parked;
      // A wait for replies stays parked through every other message.
      const wanted = message.id > parked.cursor && (parked.replyTo === undefined || parked.replyTo === replyTo);
      if (socket.readyState === WebSocket.OPEN && wanted) {
        socket.send("ready");
        socket.close(1000, "Message available");
      }
    }
    return message;
  }

  /**
   * Keeps at most messagesPerChannel messages by deleting the oldest, with their queued deliveries.
   * It runs in the same turn as the insert, so the cap holds exactly, and it reuses prunedThrough
   * so a reader who falls behind gets missed: true, as with retention.
   */
  private trim(newestId: number) {
    const through = newestId - limits.messagesPerChannel;
    if (through <= 0) return;
    const { oldest } = this.ctx.storage.sql.exec<{ oldest: number | null }>(
      "SELECT MIN(id) AS oldest FROM messages",
    ).one();
    if (oldest === null || oldest > through) return;
    const { count } = this.ctx.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM messages WHERE id <= ?", through,
    ).one();
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE id <= ?", through);
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE messageId <= ?", through);
    if (through > Number(this.getMeta("prunedThrough") ?? 0)) this.setMeta("prunedThrough", String(through));
    const ref = this.channelRef();
    record(this.env, {
      event: "retention_pruned", surface: "channel", outcome: "ok", reason: "messagesPerChannel", count,
      workspaceId: ref?.workspaceId, project: ref?.projectId, channel: ref?.channelKey,
    });
  }

  /**
   * Makes sure a channel with messages has a retention check coming. It also re-arms one that a
   * failed alarm dropped, and lets a retention shortened by bus_channel_update reach an idle channel.
   */
  async ensurePruneScheduled(): Promise<void> {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM messages LIMIT 1").toArray().length === 0) return;
    if (this.getMeta("nextPruneAt") !== null && await this.ctx.storage.getAlarm() !== null) return;
    const at = Date.now() + pruneIntervalMs;
    this.setMeta("nextPruneAt", String(at));
    await this.scheduleAlarm(at);
  }

  private channelRef(): ChannelRef | null {
    const stored = this.getMeta("channel");
    return stored === null ? null : JSON.parse(stored) as ChannelRef;
  }

  /** Messages after a cursor that match the filter, oldest first. */
  private after(cursor: number, { replyTo }: MessageFilter, limit: number): Message[] {
    return this.ctx.storage.sql.exec<MessageRow>(
      `SELECT ${messageColumns} FROM messages WHERE id > ?${replyTo === undefined ? "" : " AND replyTo = ?"}
       ORDER BY id LIMIT ?`,
      ...(replyTo === undefined ? [cursor, limit] : [cursor, replyTo, limit]),
    ).toArray().map(toMessage);
  }

  /** The returned cursor belongs to the filter: reading on from it without one skips other messages. */
  async read(after: number, filter: MessageFilter = {}): Promise<Page> {
    const cursor = startOf(after, filter);
    const messages = this.after(cursor, filter, pageSize);
    const prunedThrough = Number(this.getMeta("prunedThrough") ?? 0);
    // Every id up to prunedThrough is gone, so an empty page moves the cursor past them; otherwise
    // a reader behind them would get missed: true again on every read and never park in a wait.
    const page: Page = { messages, cursor: messages.at(-1)?.id ?? Math.max(cursor, prunedThrough) };
    if (cursor < prunedThrough) page.missed = true;
    return page;
  }

  /** Messages older than `before` (or the newest ones, when null), newest first. */
  async history(before: number | null, limit: number): Promise<HistoryPage> {
    // One extra row tells whether there is an older page.
    const rows = this.ctx.storage.sql.exec<MessageRow>(
      `SELECT ${messageColumns} FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER, limit + 1,
    ).toArray();
    const messages = rows.slice(0, limit).map(toMessage);
    return { messages, before: rows.length > limit ? messages.at(-1)!.id : null };
  }

  /** The id of the newest message, or 0 for a channel that never had one. Never before deleted ids. */
  async latest(): Promise<number> {
    return this.newestId();
  }

  private newestId(): number {
    const { id } = this.ctx.storage.sql.exec<{ id: number }>("SELECT COALESCE(MAX(id), 0) AS id FROM messages").one();
    return Math.max(id, Number(this.getMeta("prunedThrough") ?? 0));
  }

  async subscribe(
    channel: ChannelRef, agentId: string, url: string,
  ): Promise<(SubscriptionInfo & { secret: string }) | { exceeded: LimitName }> {
    // No await between these counts and the insert, so the caps hold under concurrent calls.
    const { mine, total } = this.ctx.storage.sql.exec<{ mine: number; total: number }>(
      "SELECT COALESCE(SUM(agentId = ?), 0) AS mine, COUNT(*) AS total FROM subscriptions", agentId,
    ).one();
    if (mine >= limits.webhooksPerAgentPerChannel) return { exceeded: "webhooksPerAgentPerChannel" };
    if (total >= limits.webhooksPerChannel) return { exceeded: "webhooksPerChannel" };
    const subscriptionId = `sub_${hex(crypto.getRandomValues(new Uint8Array(12)))}`;
    const secret = `whsec_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
    const createdAt = Date.now();
    this.ctx.storage.sql.exec(`
      INSERT INTO subscriptions (id, workspaceId, projectId, channelKey, agentId, url, secret, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, subscriptionId, channel.workspaceId, channel.projectId, channel.channelKey, agentId, url, secret, createdAt);
    record(this.env, {
      event: "webhook_subscribed", surface: "webhook", outcome: "ok", workspaceId: channel.workspaceId, agentId,
      project: channel.projectId, channel: channel.channelKey, host: new URL(url).hostname,
    });
    return { subscriptionId, url, secret, createdAt };
  }

  async subscriptions(agentId: string): Promise<SubscriptionInfo[]> {
    return this.ctx.storage.sql.exec<SubscriptionInfo>(
      "SELECT id AS subscriptionId, url, createdAt FROM subscriptions WHERE agentId = ? ORDER BY createdAt",
      agentId,
    ).toArray();
  }

  async unsubscribe(agentId: string, subscriptionId: string): Promise<boolean> {
    const [removed] = this.ctx.storage.sql.exec<{ url: string } & ChannelRef>(
      "DELETE FROM subscriptions WHERE id = ? AND agentId = ? RETURNING url, workspaceId, projectId, channelKey",
      subscriptionId, agentId,
    ).toArray();
    if (!removed) return false;
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscriptionId = ?", subscriptionId);
    record(this.env, {
      event: "webhook_unsubscribed", surface: "webhook", outcome: "ok", workspaceId: removed.workspaceId, agentId,
      project: removed.projectId, channel: removed.channelKey, host: new URL(removed.url).hostname,
    });
    return true;
  }

  /**
   * Erases everything this channel stores: messages, webhooks with their secrets, queued
   * deliveries and metadata. Idempotent: if the object is touched again, the constructor recreates
   * empty tables.
   *
   * Pass reusable when a channel with the same name may be created again, which reaches this same
   * object. It keeps the tables, because the object may still be in memory and would not run its
   * constructor, and the newest message id, because readers still hold cursors from before: ids
   * starting over at 1 would stay below those cursors, so new messages would never be seen.
   */
  async purge({ reusable = false }: { reusable?: boolean } = {}): Promise<void> {
    const newest = reusable ? this.newestId() : 0;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1001, "Channel deleted");
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (!reusable) return;
    this.createTables();
    if (newest === 0) return;
    // AUTOINCREMENT continues after the highest id a table ever had, even once that row is gone.
    this.ctx.storage.sql.exec("INSERT INTO messages (id, sender, body, createdAt) VALUES (?, '', '', 0)", newest);
    this.ctx.storage.sql.exec("DELETE FROM messages");
    this.setMeta("prunedThrough", String(newest));
  }

  override async alarm(): Promise<void> {
    try {
      await this.runAlarm();
    } catch (error) {
      // Rethrow so the alarm's built-in retry still happens.
      recordError(this.env, { event: "unhandled_error", surface: "channel" }, error);
      throw error;
    }
  }

  /**
   * Always schedules the next wake, whatever fails, so one bad alarm (a D1 outage, say) cannot stop
   * deliveries or retention on this channel for good.
   */
  private async runAlarm(): Promise<void> {
    try {
      await this.runDue();
    } finally {
      const { next } = this.ctx.storage.sql.exec<{ next: number | null }>(
        "SELECT MIN(nextAt) AS next FROM deliveries",
      ).one();
      const nextPrune = this.getMeta("nextPruneAt");
      const wakes = [next, nextPrune === null ? null : Number(nextPrune)].filter((at) => at !== null);
      if (wakes.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...wakes), Date.now()));
    }
  }

  private async runDue(): Promise<void> {
    const due = this.ctx.storage.sql.exec<DueDelivery>(`
      SELECT d.subscriptionId, d.attempts, s.url, s.secret, s.agentId,
             s.workspaceId, s.projectId, s.channelKey, ${messageFields.map((field) => `m.${field}`).join(", ")}
      FROM deliveries d
      JOIN subscriptions s ON s.id = d.subscriptionId
      JOIN messages m ON m.id = d.messageId
      WHERE d.nextAt <= ?
      ORDER BY d.messageId
      LIMIT ?
    `, Date.now(), deliveryBatch).toArray();
    const settled = await Promise.allSettled(due.map((delivery) => this.deliver(delivery)));
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") return;
      // Not an attempt: the receiver was never reached (D1 failed, say). Try again later without a busy loop.
      const { subscriptionId, id, workspaceId, agentId } = due[index];
      this.postpone(subscriptionId, id, retryDelaysMs[0]);
      recordError(this.env, { event: "webhook_delivery", surface: "webhook", workspaceId, agentId }, outcome.reason);
    });
    const pruneAt = this.getMeta("nextPruneAt");
    if (pruneAt !== null && Number(pruneAt) <= Date.now()) {
      try {
        await this.prune();
      } catch (error) {
        // Check again later rather than leave nextPruneAt in the past with no alarm behind it.
        this.setMeta("nextPruneAt", String(Date.now() + pruneIntervalMs));
        recordError(this.env, { event: "retention_pruned", surface: "channel" }, error);
      }
    }
  }

  private postpone(subscriptionId: string, messageId: number, delayMs: number) {
    this.ctx.storage.sql.exec(
      "UPDATE deliveries SET nextAt = ? WHERE subscriptionId = ? AND messageId = ?",
      Date.now() + delayMs, subscriptionId, messageId,
    );
  }

  /**
   * The retention limit in milliseconds, or null to keep messages forever. MAX_RETENTION_DAYS caps
   * it here, so the ceiling holds whichever path set the default or the channel's override.
   */
  private async retentionMs(): Promise<number | null> {
    const days = clampRetention(await this.retentionDays(), maxRetentionDays(this.env.MAX_RETENTION_DAYS));
    return days === null ? null : days * dayMs;
  }

  private async retentionDays(): Promise<number | null> {
    const ref = this.channelRef();
    if (ref !== null) {
      const days = await channelRetentionDays(this.env.CONTROL, ref.workspaceId, ref.projectId, ref.channelKey);
      if (days !== null) return days > 0 ? days : null;
    }
    return defaultRetentionDays(this.env.MESSAGE_RETENTION_DAYS);
  }

  /** Deletes messages older than the retention limit, with any webhook deliveries still queued for them. */
  private async prune(): Promise<void> {
    const retention = await this.retentionMs();
    const now = Date.now();
    if (retention !== null) {
      const { last } = this.ctx.storage.sql.exec<{ last: number | null }>(
        "SELECT MAX(id) AS last FROM messages WHERE createdAt < ?", now - retention,
      ).one();
      if (last !== null) {
        // Counted separately: rowsWritten also counts index entries.
        const { count } = this.ctx.storage.sql.exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM messages WHERE id <= ?", last,
        ).one();
        this.ctx.storage.sql.exec("DELETE FROM messages WHERE id <= ?", last);
        this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE messageId <= ?", last);
        if (last > Number(this.getMeta("prunedThrough") ?? 0)) this.setMeta("prunedThrough", String(last));
        const ref = this.channelRef();
        record(this.env, {
          event: "retention_pruned", surface: "channel", outcome: "ok", count,
          workspaceId: ref?.workspaceId, project: ref?.projectId, channel: ref?.channelKey,
        });
      }
    }
    // Keep checking while there is something to delete; otherwise the next post starts the checks again.
    const empty = this.ctx.storage.sql.exec("SELECT 1 FROM messages LIMIT 1").toArray().length === 0;
    this.setMeta("nextPruneAt", retention === null || empty ? null : String(now + pruneIntervalMs));
  }

  private async scheduleAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  private async deliver(delivery: DueDelivery): Promise<void> {
    const { subscriptionId, agentId, workspaceId, projectId, channelKey } = delivery;
    // Only the hostname is logged: a webhook URL's path and query can hold secrets.
    const report = (outcome: Event["outcome"], fields: Partial<Event> = {}) => record(this.env, {
      event: "webhook_delivery", surface: "webhook", outcome, workspaceId, agentId,
      project: projectId, channel: channelKey, host: new URL(delivery.url).hostname, ...fields,
    });
    const done = () => this.ctx.storage.sql.exec(
      "DELETE FROM deliveries WHERE subscriptionId = ? AND messageId = ?", subscriptionId, delivery.id,
    );

    // Bounds what one workspace can make this server send, so webhooks cannot turn its posts into a
    // flood of requests to someone else's host. It shares RL_AGENT under a key no agent can have
    // ("/" is not allowed in ids), and is skipped like the other limiters when the binding is missing.
    // Over the limit, the delivery waits for the next window; it is not an attempt.
    if (!await take(this.env, "RL_AGENT", `webhooks/${workspaceId}`, { surface: "webhook", workspaceId })) {
      this.postpone(subscriptionId, delivery.id, retryAfterSeconds * 1000);
      return;
    }

    // A suspended (or deleted) workspace drops the delivery but keeps the subscription, so webhooks
    // resume when it is unsuspended. Without this check the access check below would remove them.
    const state = await workspaceState(this.env.CONTROL, workspaceId);
    if (state === "suspended" || state === "deleted") {
      done();
      report("dropped", { reason: `workspace_${state}` });
      return;
    }

    // A subscriber who lost read access stops receiving messages, and the subscription goes away.
    if (!await canAccessChannel(this.env.CONTROL, { workspaceId, agentId }, projectId, channelKey, false)) {
      await this.unsubscribe(agentId, subscriptionId);
      report("unsubscribed", { reason: "access_lost" });
      return;
    }

    const message = toMessage(delivery);
    const body = JSON.stringify({
      type: "message", subscriptionId, project: projectId, channel: channelKey, message, cursor: message.id,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    let delivered = false;
    let status = 0; // stays 0 for a network error or timeout
    const start = Date.now();
    try {
      const response = await fetch(delivery.url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(deliveryTimeoutMs),
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "sidebus",
          "X-Bus-Delivery": `${subscriptionId}:${message.id}`,
          "X-Bus-Timestamp": timestamp,
          "X-Bus-Signature": await signWebhook(delivery.secret, timestamp, body),
        },
        body,
      });
      delivered = response.ok;
      status = response.status;
      await response.body?.cancel();
    } catch {
      delivered = false;
    }

    const attempts = delivery.attempts + 1;
    // A 4xx other than 408 or 429 means the receiver refuses this request; retrying only adds traffic.
    const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (delivered || refused || delivery.attempts >= retryDelaysMs.length) {
      done();
      report(delivered ? "delivered" : "dropped", { status, attempts, ms: since(start) });
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE deliveries SET attempts = attempts + 1, nextAt = ? WHERE subscriptionId = ? AND messageId = ?",
        Date.now() + retryDelaysMs[delivery.attempts], subscriptionId, delivery.id,
      );
      report("retry", { status, attempts, ms: since(start) });
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/wait" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 404 });
    }
    const after = Number(url.searchParams.get("cursor"));
    const reply = url.searchParams.get("replyTo");
    const filter: MessageFilter = reply === null ? {} : { replyTo: Number(reply) };
    const cursor = startOf(after, filter);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(cursor)) {
      return new Response(null, { status: 400 });
    }
    // Check and register in the same turn so an append cannot slip between them.
    if (this.after(cursor, filter, 1).length) {
      return new Response(null, { status: 204 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ cursor, ...filter } satisfies Parked);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketError(socket: WebSocket): void {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, "Socket error");
  }
}

/**
 * Resolves to "message" when the channel has a message after the cursor that matches the filter (or
 * closed the wait), else "timeout".
 */
export async function waitForMessage(
  channel: DurableObjectStub<ChannelDO>, cursor: number, timeoutMs: number, signal?: AbortSignal,
  { replyTo }: MessageFilter = {},
): Promise<"message" | "timeout"> {
  signal?.throwIfAborted();
  const reply = replyTo === undefined ? "" : `&replyTo=${replyTo}`;
  const response = await channel.fetch(`https://channel/wait?cursor=${cursor}${reply}`, {
    headers: { Upgrade: "websocket" },
  });
  if (response.status === 204) return "message";
  const socket = response.webSocket;
  if (!socket) throw new Error("Could not subscribe to the channel");

  try {
    return await new Promise<"message" | "timeout">((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        finish();
        reject(signal?.reason);
      };
      const done = () => {
        finish();
        resolve("message");
      };
      const timer = setTimeout(() => {
        finish();
        resolve("timeout");
      }, timeoutMs);
      socket.addEventListener("message", done, { once: true });
      socket.addEventListener("close", done, { once: true });
      socket.addEventListener("error", done, { once: true });
      signal?.addEventListener("abort", abort, { once: true });
      socket.accept();
      if (signal?.aborted) abort();
    });
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close(1000, "Wait complete");
  }
}
