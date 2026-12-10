import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// .env.test (mode 600, gitignored, written by scripts/neon-env.sh test) holds the test branch's DATABASE_URL,
// DATABASE_URL_UNPOOLED and TEST_DB_ENDPOINT_ID. Everything else is a dummy literal: Stripe is mocked with msw.
const envFile = fileURLToPath(new URL(".env.test", import.meta.url));
const fromFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    fileParallelism: false,
    // Node 25+ prints a localStorage warning when msw probes for Web Storage; nothing here uses it.
    execArgv: ["--no-experimental-webstorage"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      TZ: "UTC",
      LOG_LEVEL: "silent",
      STRIPE_SECRET_KEY: "sk_test_dummy",
      STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
      STRIPE_MAX_NETWORK_RETRIES: "0",
      // Blank (= unset) so a developer's shell can't leak a real value into the tests.
      DEMO: "",
      PUBLIC_BASE_URL: "",
      TRIGGERS: "",
      ...fromFile,
    },
  },
});
