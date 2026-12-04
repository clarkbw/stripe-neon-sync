import { pgSchema } from "drizzle-orm/pg-core";

// Every table the sync owns lives in the Postgres schema "stripe", apart from the app's "public" (spec §3.1).
export const stripeSchema = pgSchema("stripe");
