import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { log } from "../../lib/log.ts";
import { dbNow } from "../clock.ts";
import { isResourceMissing } from "../errors.ts";
import type { Deleted, Page } from "./types.ts";

// Stripe timestamps are Unix seconds.
export const at = (seconds: number): Date => new Date(seconds * 1000);
export const atOrNull = (seconds: number | null | undefined): Date | null => (seconds == null ? null : at(seconds));

// An expandable field: an ID, or the object when it was expanded.
export const idOf = (value: string | { id: string }): string => (typeof value === "string" ? value : value.id);

// The WHERE of ON CONFLICT … DO UPDATE: only a later read replaces a row (spec §4.7).
export const newer = (syncedAt: PgColumn): SQL => sql`${syncedAt} < excluded.synced_at`;

// retrieve() for one object; a 404 resource_missing means it's gone. A key for another Stripe account (or sandbox)
// than the one sending the webhooks gets exactly this answer for everything, so say so.
export async function fetchOrDeleted<T>(id: string, retrieve: () => Promise<T | Deleted>): Promise<T | Deleted> {
  try {
    return await retrieve();
  } catch (err) {
    if (!isResourceMissing(err)) throw err;
    log.warn("Stripe has no such object; marking it deleted. If that's unexpected, check STRIPE_SECRET_KEY is for the account sending the webhooks", { id });
    return { deleted: true, id };
  }
}

// Walks a Stripe list endpoint page by page, noting (by the database's clock) when each page was requested.
export async function* pages<T extends { id: string }>(
  fetchPage: (startingAfter: string | undefined) => Promise<{ data: T[]; has_more: boolean }>,
): AsyncIterable<Page<T>> {
  let startingAfter: string | undefined;
  for (;;) {
    const fetchedAt = await dbNow();
    const page = await fetchPage(startingAfter);
    yield { fetchedAt, data: page.data };
    if (!page.has_more || page.data.length === 0) return;
    startingAfter = page.data[page.data.length - 1]!.id;
  }
}
