// Applies drizzle/ migrations over the direct (unpooled) URL.
//   npm run db:migrate          the test branch, from .env.test; refuses any other endpoint
//   npm run db:migrate:dev      the dev branch, from .env.local (--any-branch)
//   DATABASE_URL_UNPOOLED=… node scripts/migrate.ts --any-branch    any branch, e.g. main before a deploy
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { connectionString } from "../src/db/client.ts";

export function assertMigrationTarget(url: string | undefined, testEndpointId: string | undefined, anyBranch: boolean): void {
  if (!url) throw new Error("DATABASE_URL_UNPOOLED is not set");
  if (anyBranch) return;
  if (!testEndpointId) throw new Error("TEST_DB_ENDPOINT_ID is not set; pass --any-branch to migrate another branch");
  if (new URL(url).hostname.split(".")[0] !== testEndpointId) {
    throw new Error(`refusing to migrate: DATABASE_URL_UNPOOLED is not the test endpoint ${testEndpointId} (pass --any-branch)`);
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { "any-branch": { type: "boolean", default: false } } });
  const url = process.env.DATABASE_URL_UNPOOLED;
  assertMigrationTarget(url, process.env.TEST_DB_ENDPOINT_ID, values["any-branch"]);
  const client = new pg.Client({ connectionString: connectionString(url!) });
  await client.connect();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)) });
    console.log("migrations applied");
  } finally {
    await client.end();
  }
}
