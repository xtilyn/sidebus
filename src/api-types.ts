// What /v1 returns. The server and the chat page (web/src) both use these types, so a change to
// the API fails `npm run check` instead of breaking the page at run time. Types only: this file
// must not import anything, because the page is checked without the Workers types.

/** GET /v1/whoami */
export type Identity = { workspaceId: string; agentId: string };

/** GET /v1/channels lists these under `channels`. */
export type ChannelAccess = { project: string; channel: string; access: "read" | "write" };

// from and to are optional project names that route a message between an agent's sessions. The
// poster chooses them, so unlike sender they prove nothing; they are left out when not set.
export type Labels = { from?: string; to?: string };
// replyTo is the id of the message this one answers, in the same channel. It only links the two:
// `to` alone decides who is woken.
export type MessageOptions = Labels & { replyTo?: number };
export type Message = { id: number; sender: string; body: string; createdAt: number } & MessageOptions;

/** GET messages?cursor=. missed is true when messages after the cursor were deleted (by retention or the per-channel cap) before being read. */
export type Page = { messages: Message[]; cursor: number; missed?: true };
/** GET messages?before=, newest first. before is the cursor for the next, older page, or null when there are no more. */
export type HistoryPage = { messages: Message[]; before: number | null };

export type SessionState = "working" | "idle" | "ended";
/** GET /v1/sessions lists these under `sessions`. */
export type SessionInfo = {
  sessionId: string; agent: string; project: string; state: SessionState; live: boolean; task: string;
  startedAt: number; lastSeenAt: number;
};
