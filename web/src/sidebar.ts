import type { ChannelAccess, ChannelRef, SessionInfo } from "./api";
import { byId, el } from "./dom";

export const channelKey = ({ project, channel }: ChannelRef) => `${project}/${channel}`;

const channelList = byId("channels", HTMLUListElement);
const sessionList = byId("sessions", HTMLUListElement);

export function showChannels(channels: ChannelAccess[], unread: Map<string, number>, current: string | null) {
  // The project matters only when there are several.
  const severalProjects = new Set(channels.map(({ project }) => project)).size > 1;
  const focused = channelList.querySelector<HTMLAnchorElement>("a:focus")?.hash;
  channelList.replaceChildren(...channels.map((ref) => {
    const key = channelKey(ref);
    const link = el("a", { className: "row", href: `#/${key}` },
      el("span", { className: "accent", ariaHidden: "true" }, "#"), el("span", { className: "name" }, ref.channel));
    if (severalProjects) link.append(el("span", { className: "project" }, ref.project));
    const count = unread.get(key) ?? 0;
    if (count) {
      link.append(el("span", { className: "unread" }, count >= 50 ? "50+" : String(count),
        el("span", { className: "sr-only" }, " unread")));
    }
    if (key === current) link.ariaCurrent = "page";
    return el("li", {}, link);
  }));
  // The rows are new elements, so give the keyboard focus back to the same channel.
  if (focused) [...channelList.querySelectorAll("a")].find(({ hash }) => hash === focused)?.focus();
  byId("no-channels", HTMLElement).hidden = channels.length > 0;
}

export function showSessions(sessions: SessionInfo[]) {
  const live = sessions.filter((session) => session.live)
    .sort((a, b) => Number(b.state === "working") - Number(a.state === "working") || a.project.localeCompare(b.project));
  sessionList.replaceChildren(...live.map(({ project, state, task, agent }) => {
    const working = state === "working";
    return el("li", { className: "row session", title: `Agent ${agent}` },
      el("span", { className: working ? "good" : "", ariaHidden: "true" }, working ? "●" : "○"),
      el("div", {}, el("span", { className: "name" }, project),
        el("p", { className: "task" }, working ? task || "working" : "idle")));
  }));
  byId("no-sessions", HTMLElement).hidden = live.length > 0;
}
