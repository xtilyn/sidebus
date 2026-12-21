import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          GITHUB_CLIENT_ID: "test-id",
          GITHUB_CLIENT_SECRET: "test-secret",
          SESSION_SIGNING_KEY: "a".repeat(64),
        },
      },
    }),
  ],
});
