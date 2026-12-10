import { describe, expect, it } from "vitest";
import { getPool } from "../src/db/client.ts";
import { assertTestDatabase } from "./db.ts";

describe("the test harness", () => {
  it("reaches the test branch", async () => {
    const { rows } = await getPool().query<{ one: number }>("select 1 as one");
    expect(rows[0]!.one).toBe(1);
  });

  it("refuses to truncate anything but the test endpoint", () => {
    const url = "postgres://tester@ep-test-456-pooler.us-east-2.aws.neon.tech/neondb";
    expect(() => assertTestDatabase(url, "ep-other-123")).toThrow(/refusing/);
    expect(() => assertTestDatabase(url, undefined)).toThrow(/TEST_DB_ENDPOINT_ID/);
    expect(() => assertTestDatabase(undefined, "ep-test-456")).toThrow(/refusing/);
    expect(() => assertTestDatabase(url, "ep-test-456")).not.toThrow();
  });
});
