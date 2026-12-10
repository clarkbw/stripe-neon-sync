import { afterAll, afterEach, vi } from "vitest";
import { settle } from "./background.ts";
import { resetCalls, server } from "./msw.ts";

// waitUntil promises are collected so tests can `await settle()`; attachDatabasePool is a no-op spy.
// parseTriggerDelivery lives in "@neon/functions/triggers", which is not mocked, so it stays real.
vi.mock("@neon/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@neon/functions")>();
  const { track } = await import("./background.ts");
  return {
    ...actual,
    waitUntil: vi.fn((promise: Promise<unknown>) => track(promise)),
    attachDatabasePool: vi.fn(),
  };
});

// Listen before any test module runs, so the Stripe client's fetch goes through msw.
server.listen({ onUnhandledRequest: "error" });

afterEach(async () => {
  await settle();
  server.resetHandlers();
  resetCalls();
  vi.unstubAllEnvs();
});

afterAll(() => {
  server.close();
});
