import privacy from "../PRIVACY.md";
import terms from "../TERMS.md";

// The privacy note and terms describe a hosted service, not the code, so they are off unless the
// operator sets LEGAL_PAGES=1. When on, /privacy and /terms serve PRIVACY.md and TERMS.md (bundled
// as text by the wrangler.jsonc rule) with {{OPERATOR}} from LEGAL_OPERATOR and {{DOMAIN}} from
// the service's own host, the consent page links them, and sign-up records the terms version.

export type LegalEnv = { LEGAL_PAGES?: string; LEGAL_OPERATOR?: string };

export const legalPagesOn = (env: LegalEnv) => ["1", "true"].includes(env.LEGAL_PAGES?.trim().toLowerCase() ?? "");

/** The version line of TERMS.md, stored in users.terms_version at sign-up. */
export const termsVersion = terms.match(/^Version: *(\S+)/m)?.[1] ?? "unversioned";

const pages: Record<string, string> = { "/privacy": privacy, "/terms": terms };

/** The page for /privacy or /terms, or null for any other path or when the pages are off. */
export function legalPage(pathname: string, env: LegalEnv, serviceUrl: string): Response | null {
  const text = pages[pathname];
  if (text === undefined || !legalPagesOn(env)) return null;
  const body = text
    .replace(/^<!--[\s\S]*?-->\s*/, "") // the template note for people reading the repository
    .replaceAll("{{OPERATOR}}", env.LEGAL_OPERATOR?.trim() || "the operator of this service")
    .replaceAll("{{DOMAIN}}", new URL(serviceUrl).hostname);
  // Plain text, so nothing in the file can run as HTML on the service's origin.
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
