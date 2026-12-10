import { and, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/client.ts";
import { type EventSource, syncEvents } from "../db/stripe-schema.ts";
import { log } from "../lib/log.ts";

export type SyncEvent = typeof syncEvents.$inferSelect;
export type NewSyncEvent = {
  id: string;
  type: string;
  objectType: string;
  objectId: string;
  source: EventSource;
  created: Date;
};

// A processing row claimed longer ago than this is stuck: its isolate died (spec §4.4).
export const STALE_CLAIM_MINUTES = 10;

// true when the event is new. A redelivery of the same evt_ ID is a no-op (spec §4.1). The row is due at once,
// so the sweep picks it up if the isolate dies before waitUntil runs.
export async function recordEvent(e: NewSyncEvent): Promise<boolean> {
  const rows = await db()
    .insert(syncEvents)
    .values({ ...e, status: "pending", attempts: 0, nextAttemptAt: sql`now()` })
    .onConflictDoNothing({ target: syncEvents.id })
    .returning({ id: syncEvents.id });
  return rows.length === 1;
}

// null: another worker has it, or it's finished.
export async function claimEvent(id: string): Promise<SyncEvent | null> {
  const rows = await db()
    .update(syncEvents)
    .set({ status: "processing", attempts: sql`${syncEvents.attempts} + 1`, claimedAt: sql`now()` })
    .where(and(eq(syncEvents.id, id), inArray(syncEvents.status, ["pending", "failed"])))
    .returning();
  return rows[0] ?? null;
}

// The sweep's claim, as one statement:
//   UPDATE stripe.sync_events SET status = 'processing', attempts = attempts + 1, claimed_at = now()
//   WHERE id IN (SELECT id FROM stripe.sync_events
//                WHERE (status IN ('pending','failed') AND next_attempt_at <= now())
//                   OR (status = 'processing' AND claimed_at < now() - interval '10 minutes')
//                ORDER BY next_attempt_at LIMIT $limit FOR UPDATE SKIP LOCKED)
//   RETURNING *
export async function claimDue(limit = 25): Promise<SyncEvent[]> {
  const due = db()
    .select({ id: syncEvents.id })
    .from(syncEvents)
    .where(
      or(
        and(inArray(syncEvents.status, ["pending", "failed"]), lte(syncEvents.nextAttemptAt, sql`now()`)),
        and(
          eq(syncEvents.status, "processing"),
          lt(syncEvents.claimedAt, sql.raw(`now() - interval '${STALE_CLAIM_MINUTES} minutes'`)),
        ),
      ),
    )
    .orderBy(syncEvents.nextAttemptAt)
    .limit(limit)
    .for("update", { skipLocked: true });
  return db()
    .update(syncEvents)
    .set({ status: "processing", attempts: sql`${syncEvents.attempts} + 1`, claimedAt: sql`now()` })
    .where(inArray(syncEvents.id, due))
    .returning();
}

export async function markDone(id: string): Promise<void> {
  await db().update(syncEvents).set({ status: "done", processedAt: sql`now()`, lastError: null }).where(eq(syncEvents.id, id));
}

export async function markFailed(id: string, error: string, nextAttemptAt: Date): Promise<void> {
  await db().update(syncEvents).set({ status: "failed", lastError: error, nextAttemptAt }).where(eq(syncEvents.id, id));
}

// Dead events stay for inspection; this log line is what an alert hooks into.
export async function markDead(id: string, error: string): Promise<void> {
  const rows = await db()
    .update(syncEvents)
    .set({ status: "dead", lastError: error, processedAt: sql`now()` })
    .where(eq(syncEvents.id, id))
    .returning({ type: syncEvents.type, objectId: syncEvents.objectId, attempts: syncEvents.attempts });
  const row = rows[0];
  log.error("event dead", { id, type: row?.type, objectId: row?.objectId, attempts: row?.attempts, error });
}
