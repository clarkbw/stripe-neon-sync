import type { db } from "../../db/client.ts";

export type Db = ReturnType<typeof db>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// What fetch returns for an object Stripe reports deleted, or no longer has (404 resource_missing).
export type Deleted = { deleted: true; id: string };

// One page of a list, with when it was requested (spec §4.6: a backfill row is only as new as its page).
export type Page<T> = { fetchedAt: Date; data: T[] };

// One Stripe object type the sync mirrors (spec §4.3). Declared as methods so that a SyncedObject<Stripe.Customer>
// fits in a list of SyncedObject<{ id: string }>.
export interface SyncedObject<T extends { id: string }> {
  readonly objectType: string;
  readonly eventTypes: readonly string[];
  fetch(id: string): Promise<T | Deleted>;
  listPages(): AsyncIterable<Page<T>>;
  // Writes the row unless the stored one was read later. true when it wrote.
  upsert(tx: Tx, object: T, fetchedAt: Date, eventId: string | null): Promise<boolean>;
  markDeleted(tx: Tx, id: string, fetchedAt: Date, eventId: string | null): Promise<void>;
}

export function isDeleted(x: unknown): x is Deleted {
  return typeof x === "object" && x !== null && (x as { deleted?: unknown }).deleted === true;
}
