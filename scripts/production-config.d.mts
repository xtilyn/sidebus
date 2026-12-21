// Types for test/deploy.test.ts; the script itself is plain JavaScript run by Node.
export class ConfigError extends Error {}
export function stripJsonc(text: string): string;
export function buildProductionConfig(templateText: string, env: Record<string, string | undefined>): Record<string, any>;
export function renderProductionConfig(config: Record<string, unknown>): string;
