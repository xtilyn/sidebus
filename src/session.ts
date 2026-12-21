import type { Identity } from "./control";

// MCP session IDs are signed to the OAuth identity, so one agent cannot use another agent's session.
// The key is a dedicated secret, separate from the GitHub OAuth secret, and can be rotated with a
// rollover: SESSION_SIGNING_KEY signs, and SESSION_SIGNING_KEY_PREVIOUS is still accepted.

export interface SessionEnv {
  SESSION_SIGNING_KEY?: string;
  SESSION_SIGNING_KEY_PREVIOUS?: string;
}

export type SessionKeys = { current: CryptoKey; previous: CryptoKey | null };

const keyPattern = /^(?:[0-9a-f]{2}){32,}$/i; // at least 32 bytes as hex, e.g. `openssl rand -hex 32`
const sessionPattern = /^([a-f0-9]{64})\.([a-f0-9]{64})$/;
const textEncoder = new TextEncoder();
const cache = new Map<string, Promise<CryptoKey>>();

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(value: string) {
  return Uint8Array.from(value.match(/../g)!, (byte) => Number.parseInt(byte, 16));
}

function importKey(value: string): Promise<CryptoKey> {
  let key = cache.get(value);
  if (!key) {
    key = crypto.subtle.importKey("raw", fromHex(value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    cache.set(value, key);
  }
  return key;
}

/** Loads the signing keys, or explains which secret is missing or malformed (never its value). */
export async function loadSessionKeys(env: SessionEnv): Promise<SessionKeys | { error: string }> {
  const current = env.SESSION_SIGNING_KEY?.trim();
  const previous = env.SESSION_SIGNING_KEY_PREVIOUS?.trim() || null;
  if (!current) return { error: "SESSION_SIGNING_KEY is not set" };
  if (!keyPattern.test(current)) return { error: "SESSION_SIGNING_KEY must be at least 64 hex characters" };
  if (previous !== null && !keyPattern.test(previous)) {
    return { error: "SESSION_SIGNING_KEY_PREVIOUS must be at least 64 hex characters" };
  }
  return {
    current: await importKey(current),
    previous: previous === null || previous.toLowerCase() === current.toLowerCase() ? null : await importKey(previous),
  };
}

function sessionIdentity(identity: Identity, id: string) {
  // The label is the project's old name. It is part of every signature, so changing it would
  // invalidate the session IDs of every connected client.
  return textEncoder.encode(JSON.stringify(["agent-comms-server:mcp-session", identity.workspaceId, identity.agentId, id]));
}

/** Returns the public session ID: the SDK's ID followed by its signature for this identity. */
export async function signSessionId(keys: SessionKeys, identity: Identity, id: string): Promise<string> {
  return `${id}.${hex(await crypto.subtle.sign("HMAC", keys.current, sessionIdentity(identity, id)))}`;
}

/** Returns the SDK's session ID if the public ID was signed for this identity, otherwise null. */
export async function verifySessionId(keys: SessionKeys, identity: Identity, header: string): Promise<string | null> {
  const parts = sessionPattern.exec(header);
  if (!parts) return null;
  const [, id, signature] = parts;
  const message = sessionIdentity(identity, id);
  for (const key of [keys.current, keys.previous]) {
    if (key && await crypto.subtle.verify("HMAC", key, fromHex(signature), message)) return id;
  }
  return null;
}
