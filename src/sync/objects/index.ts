import { customerObject } from "./customers.ts";
import { priceObject } from "./prices.ts";
import { productObject } from "./products.ts";
import { subscriptionObject } from "./subscriptions.ts";
import type { SyncedObject } from "./types.ts";

// Every object type the sync mirrors, in backfill order. Adding one (README, "Add an object type"): a table in
// src/db/stripe-schema.ts, a migration, a file in this folder, and a line here.
export const registry: readonly SyncedObject<{ id: string }>[] = [customerObject, productObject, priceObject, subscriptionObject];

const byObjectType = new Map(registry.map((entry) => [entry.objectType, entry]));
const byEventType = new Map(registry.flatMap((entry) => entry.eventTypes.map((type) => [type, entry] as const)));

export type ObjectRef = { objectType: string; objectId: string };

export function entryForObjectType(objectType: string): SyncedObject<{ id: string }> | undefined {
  return byObjectType.get(objectType);
}

export function handledEventTypes(): string[] {
  return registry.flatMap((entry) => [...entry.eventTypes]);
}

// The object an event is about, or null when the type isn't handled or the event carries no object ID. Only the
// ID is read: the worker fetches the object itself (spec §4.2).
export function objectRef(event: { type: string; data: { object: unknown } }): ObjectRef | null {
  const entry = byEventType.get(event.type);
  if (!entry) return null;
  const id = (event.data.object as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id === "") return null;
  return { objectType: entry.objectType, objectId: id };
}
