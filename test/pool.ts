import { vi } from "vitest";
import { getPool } from "../src/db/client.ts";

// Makes every pool checkout fail, as when the compute can't be reached. pg.Pool.query checks out through
// connect(callback), and transactions through connect(), so both forms fail. Returns the restore function.
export function failPoolCheckouts(): () => void {
  const spy = vi.spyOn(getPool(), "connect").mockImplementation(((cb?: (err: Error) => void) => {
    const err = new Error("connect ECONNREFUSED");
    if (cb) return cb(err);
    return Promise.reject(err);
  }) as never);
  return () => spy.mockRestore();
}
