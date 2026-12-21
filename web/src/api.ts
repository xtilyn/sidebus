import type {
  ChannelAccess, HistoryPage, Identity, Message, MessageOptions, Page, SessionInfo,
} from "../../src/api-types";

// The only file that calls the server. The browser adds the sign-in cookie by itself; page scripts
// cannot read it.

export type { ChannelAccess, Identity, Message, SessionInfo };
export type ChannelRef = Pick<ChannelAccess, "project" | "channel">;

/** A request the server answered with an error. Any other failure means it could not be reached. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterSeconds: number) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/v1/${path}`, init);
  const body = await response.json();
  if (response.ok) return body as T;
  const retryAfter = Number(response.headers.get("Retry-After")) || 60;
  throw new ApiError(response.status, String(body?.error ?? "Unknown error"), retryAfter);
}

const messagesPath = ({ project, channel }: ChannelRef) => `channels/${project}/${channel}/messages`;

export const whoami = () => call<Identity>("whoami");
export const channels = async (signal?: AbortSignal) =>
  (await call<{ channels: ChannelAccess[] }>("channels", { signal })).channels;
export const sessions = async (signal?: AbortSignal) =>
  (await call<{ sessions: SessionInfo[] }>("sessions", { signal })).sessions;

/** Messages after the cursor. With `wait`, the server holds the request until there is one or the time is up. */
export const after = (ref: ChannelRef, cursor: number | "latest", wait: number, signal?: AbortSignal) =>
  call<Page>(`${messagesPath(ref)}?cursor=${cursor}&wait=${wait}`, { signal });

/** Messages before an id, newest first. */
export const before = (ref: ChannelRef, id: number | "latest", limit: number, signal?: AbortSignal) =>
  call<HistoryPage>(`${messagesPath(ref)}?before=${id}&limit=${limit}`, { signal });

export const post = (ref: ChannelRef, message: { body: string } & MessageOptions) =>
  call<Message>(messagesPath(ref), { method: "POST", body: JSON.stringify(message) });
