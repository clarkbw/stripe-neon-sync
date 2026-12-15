import { sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import type { Tx } from "./objects/types.ts";

// synced_at decides which read wins (spec §4.7), so every read is stamped by one clock, Postgres's, rather than each
// isolate's or laptop's own. clock_timestamp(), not now(): now() is fixed at the start of the transaction.
// Read as epoch milliseconds: Drizzle's node-postgres driver hands raw timestamps back as text, not Dates.
export async function dbNow(executor: Pick<Tx, "execute"> = db()): Promise<Date> {
  const { rows } = await executor.execute<{ ms: number }>(sql`select extract(epoch from clock_timestamp()) * 1000 as ms`);
  return new Date(Number(rows[0]!.ms));
}
