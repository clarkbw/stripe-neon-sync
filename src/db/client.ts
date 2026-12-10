import { attachDatabasePool } from "@neon/functions";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./stripe-schema.ts";

// pg 8.x warns about sslmode=require on stderr, and Neon logs stderr as ERROR, so say what we mean.
export function connectionString(raw: string): string {
  const url = new URL(raw);
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

let pool: pg.Pool | undefined;
let database: NodePgDatabase<typeof schema> | undefined;

// One pool per isolate on the pooled DATABASE_URL that Neon injects, created on first use. max 5: a worker holds a
// connection while it fetches from Stripe (spec §4.2). attachDatabasePool keeps an idle disconnect from crashing the
// isolate; outside Neon it only adds an error listener.
export function getPool(): pg.Pool {
  if (!pool) {
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error("DATABASE_URL is not set");
    pool = new pg.Pool({ connectionString: connectionString(raw), max: 5, connectionTimeoutMillis: 5000 });
    attachDatabasePool(pool);
  }
  return pool;
}

export function db(): NodePgDatabase<typeof schema> {
  database ??= drizzle({ client: getPool(), schema });
  return database;
}
