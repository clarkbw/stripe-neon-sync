import { db } from "../db/client.ts";
import { lockObject } from "./lock.ts";
import { registry } from "./objects/index.ts";

// Spec §4.6: list every registered type and mirror it. A list response is a fresh read from Stripe, so no
// per-object fetch. Each row is only as new as the moment its page was requested, so a webhook processed while
// the backfill runs is never overwritten (the upsert's synced_at guard).
export async function backfill(onPage?: (objectType: string, count: number) => void): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const entry of registry) {
    let count = 0;
    for await (const page of entry.listPages()) {
      for (const object of page.data) {
        await db().transaction(async (tx) => {
          await lockObject(tx, object.id);
          await entry.upsert(tx, object, page.fetchedAt, null);
        });
        count++;
      }
      onPage?.(entry.objectType, count);
    }
    counts[entry.objectType] = count;
  }
  return counts;
}
