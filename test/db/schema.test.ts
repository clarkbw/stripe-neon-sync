import { describe, expect, it } from "vitest";
import { getPool } from "../../src/db/client.ts";

async function rows<T>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await getPool().query(text, values)).rows as T[];
}

describe("the stripe schema", () => {
  it("holds every table the sync owns", async () => {
    const tables = await rows<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'stripe' order by table_name",
    );
    expect(tables.map((t) => t.table_name)).toEqual([
      "customers",
      "prices",
      "products",
      "subscription_items",
      "subscriptions",
      "sync_events",
      "sync_state",
    ]);
  });

  it.each(["customers", "products", "prices", "subscriptions", "subscription_items"])(
    "%s has the mirror columns",
    async (table) => {
      const cols = await rows<{ column_name: string; is_nullable: string }>(
        "select column_name, is_nullable from information_schema.columns where table_schema = 'stripe' and table_name = $1",
        [table],
      );
      expect(Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable]))).toMatchObject({
        id: "NO",
        raw: "NO",
        synced_at: "NO",
        deleted_at: "YES",
        last_event_id: "YES",
      });
    },
  );

  it("has no foreign keys", async () => {
    const fks = await rows(
      "select conname from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = 'stripe' and c.contype = 'f'",
    );
    expect(fks).toEqual([]);
  });

  it("indexes sync_events for the sweep", async () => {
    const idx = await rows<{ indexdef: string }>(
      "select indexdef from pg_indexes where schemaname = 'stripe' and indexname = 'sync_events_due_idx'",
    );
    expect(idx[0]?.indexdef).toContain("(status, next_attempt_at)");
  });
});
