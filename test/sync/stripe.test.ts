import { describe, expect, it } from "vitest";
import { classify, describeError, isResourceMissing, PermanentError } from "../../src/sync/errors.ts";
import { STRIPE_API_VERSION, stripe } from "../../src/sync/stripe.ts";
import { customer } from "../fixtures.ts";
import { calls, server, stripeError, stripeRoute } from "../msw.ts";

// The error the SDK throws when Stripe answers `response`.
async function failure(response: Response): Promise<unknown> {
  server.use(stripeRoute("get", "/v1/customers/:id", response));
  return stripe()
    .customers.retrieve("cus_test1")
    .then(
      () => {
        throw new Error("expected the request to fail");
      },
      (err: unknown) => err,
    );
}

describe("the Stripe client", () => {
  it("pins the API version and sends requests through fetch", async () => {
    server.use(stripeRoute("get", "/v1/customers/:id", customer()));
    const c = await stripe().customers.retrieve("cus_test1");
    expect(c.id).toBe("cus_test1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/v1/customers/cus_test1");
    expect(calls[0]!.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
  });
});

describe("classify", () => {
  it.each([
    [429, "rate_limit_error", undefined, "retryable"],
    [500, "api_error", undefined, "retryable"],
    [503, "api_error", undefined, "retryable"],
    [401, "authentication_error", undefined, "permanent"],
    [403, "invalid_request_error", undefined, "permanent"],
    [400, "invalid_request_error", "parameter_invalid_empty", "permanent"],
  ] as const)("HTTP %i (%s, %s) is %s", async (status, type, code, expected) => {
    expect(classify(await failure(stripeError(status, type, code)))).toBe(expected);
  });

  it("retries errors that aren't Stripe's, such as Postgres or the network", () => {
    expect(classify(new Error("Connection terminated unexpectedly"))).toBe("retryable");
  });

  it("never retries a PermanentError", () => {
    expect(classify(new PermanentError("no registry entry for invoice"))).toBe("permanent");
  });
});

describe("isResourceMissing", () => {
  it("is true for a resource_missing 404 and false for other errors", async () => {
    expect(isResourceMissing(await failure(stripeError(404, "invalid_request_error", "resource_missing")))).toBe(true);
    expect(isResourceMissing(await failure(stripeError(400, "invalid_request_error", "parameter_missing")))).toBe(false);
    expect(isResourceMissing(new Error("resource_missing"))).toBe(false);
  });
});

describe("describeError", () => {
  it("is one bounded line", () => {
    expect(describeError(new PermanentError("x"))).toBe("PermanentError: x");
    expect(describeError("plain")).toBe("plain");
    expect(describeError(new Error("a".repeat(600))).length).toBeLessThanOrEqual(501);
  });
});
