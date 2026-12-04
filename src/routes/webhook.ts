import { Hono } from "hono";
import Stripe from "stripe";
import { background } from "../background.ts";
import { config } from "../lib/config.ts";
import { log } from "../lib/log.ts";
import { objectRef } from "../sync/objects/index.ts";
import { at } from "../sync/objects/shared.ts";
import { recordEvent } from "../sync/outbox.ts";
import { cryptoProvider, stripe } from "../sync/stripe.ts";
import { processEvent } from "../sync/worker.ts";

export const webhook = new Hono();

// Spec §4.1.
webhook.post("/webhook", async (c) => {
  const signature = c.req.header("stripe-signature");
  if (!signature) return c.text("missing Stripe-Signature", 400);
  // The signature covers the exact bytes Stripe sent, so verify the raw text, never re-serialised JSON.
  const body = await c.req.text();
  let event: Stripe.Event;
  try {
    // The default tolerance (300 s) also rejects replays of an old delivery.
    event = await stripe().webhooks.constructEventAsync(body, signature, config().stripeWebhookSecret, undefined, cryptoProvider);
  } catch (err) {
    if (err instanceof Stripe.errors.StripeSignatureVerificationError) return c.text("invalid signature", 400);
    throw err;
  }

  const ref = objectRef(event);
  if (!ref) {
    log.debug("event ignored", { id: event.id, type: event.type });
    return c.json({ received: true });
  }
  // Only the event's identity and the object's ID are kept: the worker reads the object from Stripe (spec §4.2).
  // A failed insert throws, and the 500 makes Stripe deliver again.
  const isNew = await recordEvent({ id: event.id, type: event.type, ...ref, source: "webhook", created: at(event.created) });
  if (isNew) background(`event ${event.id}`, () => processEvent(event.id));
  return c.json({ received: true });
});
