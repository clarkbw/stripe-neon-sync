import Stripe from "stripe";

export type FailureClass = "retryable" | "permanent";

// An error no retry can fix, such as an event for an object type the registry doesn't know.
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

const E = Stripe.errors;

// Spec §4.4. Stripe 429, 5xx and connection errors are retried, other Stripe errors (401, 403, invalid requests)
// are not. Anything that isn't Stripe's (Postgres, the network) is retried.
export function classify(err: unknown): FailureClass {
  if (err instanceof PermanentError) return "permanent";
  if (err instanceof E.StripeRateLimitError || err instanceof E.StripeConnectionError || err instanceof E.StripeAPIError) {
    return "retryable";
  }
  if (err instanceof E.StripeError) return (err.statusCode ?? 0) >= 500 ? "retryable" : "permanent";
  return "retryable";
}

// A 404 for the object itself: it was deleted (products, for example, are not retrievable once deleted).
export function isResourceMissing(err: unknown): boolean {
  return err instanceof E.StripeInvalidRequestError && err.code === "resource_missing";
}

// One line for logs and sync_events.last_error. Never throws.
export function describeError(err: unknown): string {
  try {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  } catch {
    return "unprintable error";
  }
}
