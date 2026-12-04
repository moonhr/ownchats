import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // A second database for the tests that upgrade an older copy (campaign-numbers.test.ts, lead-ids.test.ts).
          d1Databases: ["UPGRADE_DB"],
          // Invented test values only. Access is off here, so the password sign-in is what the tests use, and a
          // copy's own vars (its address, its app switcher) are blanked so they never reach the tests.
          bindings: { TEST_MIGRATIONS: migrations, ADMIN_PASSWORD: "test-admin-password-123", ACCESS_TEAM: "", ACCESS_AUD: "", PUBLIC_URL: "", APP_SWITCHER: "" },
        },
      }),
    ],
    // Only this checkout's tests: copies in other worktrees under .claude/worktrees are not ours to run.
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // Many tests play out hours of Cron runs against D1, which takes several times longer on a shared CI runner
      // than on a laptop. The limits are there to catch a hang, so they sit far above what any test needs.
      testTimeout: 60_000,
      hookTimeout: 60_000,
    },
  };
});
