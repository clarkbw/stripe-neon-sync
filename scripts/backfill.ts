// npm run backfill: mirror everything in the Stripe account into the branch in .env.local.
// For another branch: DATABASE_URL=… STRIPE_SECRET_KEY=… node scripts/backfill.ts
import { getPool } from "../src/db/client.ts";
import { backfill } from "../src/sync/backfill.ts";

if (import.meta.main) {
  try {
    const counts = await backfill((type, n) => console.log(`${type}: ${n}`));
    console.log("backfill done", counts);
  } finally {
    await getPool().end();
  }
}
