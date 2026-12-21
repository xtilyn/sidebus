// Types for test/deploy.test.ts; the script itself is plain JavaScript run by Node.
export class SmokeError extends Error {}
export function smoke(options: {
  base: string;
  token?: string;
  project?: string;
  channel?: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}): Promise<string[]>;
