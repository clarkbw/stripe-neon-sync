import { sql } from "drizzle-orm";
import type { Tx } from "./objects/types.ts";

// Serialises fetch + upsert per Stripe object (spec §4.2), so a later fetch is never overwritten by an earlier one.
// Transaction-scoped: it works through Neon's pooled (PgBouncer transaction mode) connection and is released at
// COMMIT or ROLLBACK.
export async function lockObject(tx: Tx, objectId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`stripe:${objectId}`}::text, 0))`);
}
