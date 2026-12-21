import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { type LifecycleEnv, runPendingDeletions } from "./lifecycle";
import { purgeSessions } from "./sessions";
import { record, recordError, type TelemetryEnv } from "./telemetry";
import { purgeTokens } from "./tokens";

// The hourly cron (wrangler.jsonc triggers.crons). Each step is independent and idempotent, so a
// failed step is logged and the next hour simply tries again.

export type MaintenanceEnv = TelemetryEnv & LifecycleEnv & { OAUTH_KV: KVNamespace };
export type MaintenanceOAuth = Pick<OAuthHelpers, "purgeExpiredData" | "listUserGrants" | "revokeGrant">;

// purgeExpiredData checks one batch per run; the cursor lets the next run continue the sweep.
const oauthCursorKey = "maintenance:oauth-purge-cursor";

export async function runMaintenance(env: MaintenanceEnv, oauth: MaintenanceOAuth): Promise<void> {
  try {
    const count = await purgeTokens(env.CONTROL);
    record(env, { event: "maintenance", surface: "cron", outcome: "ok", reason: "token_purge", count });
  } catch (error) {
    recordError(env, { event: "maintenance", surface: "cron", reason: "token_purge" }, error);
  }

  try {
    const count = await purgeSessions(env.CONTROL);
    record(env, { event: "maintenance", surface: "cron", outcome: "ok", reason: "session_purge", count });
  } catch (error) {
    recordError(env, { event: "maintenance", surface: "cron", reason: "session_purge" }, error);
  }

  // Before the OAuth sweep, so grants revoked here are not left for it to find.
  try {
    const { channels, workspaces } = await runPendingDeletions(env, oauth);
    record(env, { event: "maintenance", surface: "cron", outcome: "ok", reason: "channel_purge", count: channels });
    record(env, { event: "maintenance", surface: "cron", outcome: "ok", reason: "workspace_purge", count: workspaces });
  } catch (error) {
    recordError(env, { event: "maintenance", surface: "cron", reason: "workspace_purge" }, error);
  }

  try {
    const cursor = await env.OAUTH_KV.get(oauthCursorKey) ?? undefined;
    const result = await oauth.purgeExpiredData({ cursor });
    if (result.cursor) await env.OAUTH_KV.put(oauthCursorKey, result.cursor);
    else await env.OAUTH_KV.delete(oauthCursorKey);
    record(env, {
      event: "maintenance", surface: "cron", outcome: "ok", reason: "oauth_purge",
      count: result.grantsPurged + result.tokensPurged,
    });
  } catch (error) {
    recordError(env, { event: "maintenance", surface: "cron", reason: "oauth_purge" }, error);
  }
}
