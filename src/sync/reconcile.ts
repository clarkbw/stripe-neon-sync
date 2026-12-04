import { eq } from "drizzle-orm";
import { db } from "../db/client.ts";
import { syncState } from "../db/stripe-schema.ts";
import { handledEventTypes, objectRef } from "./objects/index.ts";
import { at } from "./objects/shared.ts";
import { recordEvent } from "./outbox.ts";
import { stripe } from "./stripe.ts";
import { processEvent } from "./worker.ts";

export const CURSOR_KEY = "events_cursor";
// Each run re-reads the hour before its cursor: the Events API can list an event late, and re-seen events are free.
export const OVERLAP_S = 3600;
// With no cursor yet. The Events API keeps 30 days; the backfill is what covers a first install.
export const FIRST_LOOKBACK_S = 3 * 86_400;
// Stripe accepts up to 20 values for `types`.
const TYPES_PER_REQUEST = 20;

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function readCursor(): Promise<Date | null> {
  const [row] = await db().select().from(syncState).where(eq(syncState.key, CURSOR_KEY));
  const value = row?.value as { at?: string } | undefined;
  return value?.at ? new Date(value.at) : null;
}

export async function writeCursor(cursor: Date): Promise<void> {
  const value = { at: cursor.toISOString() };
  await db()
    .insert(syncState)
    .values({ key: CURSOR_KEY, value })
    .onConflictDoUpdate({ target: syncState.key, set: { value, updatedAt: new Date() } });
}

// Spec §4.5: replay the Events API since the cursor, record any event the outbox doesn't have, and process those.
// The cursor becomes the run's start time, written only after every page was listed and recorded, so a failed run
// is simply repeated by the next one.
export async function reconcile(opts: { now?: Date; budgetMs?: number } = {}): Promise<{
  seen: number;
  recorded: number;
  processed: number;
  cursor: string;
}> {
  const now = opts.now ?? new Date();
  const budgetMs = opts.budgetMs ?? 10 * 60_000;
  const started = Date.now();
  const cursor = await readCursor();
  const since = cursor
    ? Math.floor(cursor.getTime() / 1000) - OVERLAP_S
    : Math.floor(now.getTime() / 1000) - FIRST_LOOKBACK_S;

  let seen = 0;
  const recorded: string[] = [];
  for (const types of chunk(handledEventTypes(), TYPES_PER_REQUEST)) {
    for await (const event of stripe().events.list({ created: { gte: since }, types, limit: 100 })) {
      seen++;
      const ref = objectRef(event);
      if (!ref) continue;
      const isNew = await recordEvent({ id: event.id, type: event.type, ...ref, source: "reconcile", created: at(event.created) });
      if (isNew) recorded.push(event.id);
    }
  }
  await writeCursor(now);

  // Recorded rows are due at once, so whatever doesn't fit in the budget the sweep picks up.
  let processed = 0;
  for (const id of recorded) {
    if (Date.now() - started > budgetMs) break;
    await processEvent(id);
    processed++;
  }
  return { seen, recorded: recorded.length, processed, cursor: now.toISOString() };
}
