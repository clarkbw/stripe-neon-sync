import { db } from "../db/client.ts";
import { log } from "../lib/log.ts";
import { delayAfterFailure, MAX_ATTEMPTS } from "./backoff.ts";
import { dbNow } from "./clock.ts";
import { classify, describeError, PermanentError } from "./errors.ts";
import { lockObject } from "./lock.ts";
import { entryForObjectType } from "./objects/index.ts";
import { isDeleted } from "./objects/types.ts";
import { claimDue, claimEvent, markDead, markDone, markFailed, type SyncEvent } from "./outbox.ts";

// Spec §4.2: under the object's lock, read it from Stripe and write what Stripe says now. The connection is held
// while Stripe answers; that's why the pool has 5 connections and the sweep runs one event at a time.
export async function syncObject(objectType: string, objectId: string, eventId: string | null): Promise<void> {
  const entry = entryForObjectType(objectType);
  if (!entry) throw new PermanentError(`no registry entry for object type ${objectType}`);
  await db().transaction(async (tx) => {
    await lockObject(tx, objectId);
    const fetchedAt = await dbNow(tx);
    const object = await entry.fetch(objectId);
    if (isDeleted(object)) await entry.markDeleted(tx, objectId, fetchedAt, eventId);
    else await entry.upsert(tx, object, fetchedAt, eventId);
  });
}

// One attempt at a claimed event, then its outcome (spec §4.4). Throws only if recording the outcome fails.
export async function runClaimed(event: SyncEvent): Promise<void> {
  // Each claim counts an attempt. More claims than MAX_ATTEMPTS means earlier ones never finished: stop.
  if (event.attempts > MAX_ATTEMPTS) {
    return markDead(event.id, `abandoned: claimed ${event.attempts} times without finishing`);
  }
  try {
    await syncObject(event.objectType, event.objectId, event.id);
    await markDone(event.id);
  } catch (err) {
    const error = describeError(err);
    const delay = classify(err) === "permanent" ? null : delayAfterFailure(event.attempts);
    if (delay === null) return markDead(event.id, error);
    log.warn("sync attempt failed", { id: event.id, objectId: event.objectId, attempts: event.attempts, error });
    await markFailed(event.id, error, new Date(Date.now() + delay));
  }
}

// The webhook's and reconcile's path: claim the event, then one attempt.
export async function processEvent(id: string): Promise<void> {
  const event = await claimEvent(id);
  if (event) await runClaimed(event);
}

// The sweep trigger's path (spec §4.4). It claims one event at a time, so an event it never reaches (time budget
// spent, isolate gone) stays queued with its attempt count untouched.
export async function sweepDue(opts: { limit?: number; budgetMs?: number } = {}): Promise<{ claimed: number; processed: number }> {
  const limit = opts.limit ?? 25;
  const budgetMs = opts.budgetMs ?? 10 * 60_000;
  const started = Date.now();
  let processed = 0;
  while (processed < limit) {
    if (Date.now() - started > budgetMs) {
      log.warn("sweep: time budget spent", { processed });
      break;
    }
    const [event] = await claimDue(1);
    if (!event) break;
    await runClaimed(event);
    processed++;
  }
  return { claimed: processed, processed };
}
