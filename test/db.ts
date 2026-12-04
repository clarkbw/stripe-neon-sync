import { getTableName } from "drizzle-orm";
import { getPool } from "../src/db/client.ts";
import {
  customers,
  prices,
  products,
  subscriptionItems,
  subscriptions,
  syncEvents,
  syncState,
} from "../src/db/stripe-schema.ts";

// resetDb() truncates; it must only ever run against the test branch's endpoint.
export function assertTestDatabase(url: string | undefined, endpointId: string | undefined): void {
  if (!endpointId) throw new Error("TEST_DB_ENDPOINT_ID is not set; refusing to truncate");
  if (!url || !new URL(url).hostname.includes(endpointId)) {
    throw new Error(`DATABASE_URL is not the test endpoint ${endpointId}; refusing to truncate`);
  }
}

const TABLES = [customers, products, prices, subscriptions, subscriptionItems, syncEvents, syncState].map(
  (table) => `stripe."${getTableName(table)}"`,
);

export async function resetDb(): Promise<void> {
  assertTestDatabase(process.env.DATABASE_URL, process.env.TEST_DB_ENDPOINT_ID);
  await getPool().query(`TRUNCATE ${TABLES.join(", ")}`);
}
