import { defineConfig } from "drizzle-kit";

// generate and check work offline. The migration journal stays in Drizzle's own "drizzle" schema.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/stripe-schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL_UNPOOLED ?? "" },
});
