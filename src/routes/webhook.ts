import { Hono } from "hono";
import Stripe from "stripe";
import { background } from "../background.ts";
import { webhookSecret } from "../lib/config.ts";
import { log } from "../lib/log.ts";
import { objectRef } from "../sync/objects/index.ts";
import { at } from "../sync/objects/shared.ts";
import { backgroundSyncs } from "../sync/limit.ts";
import { recordEvent } from "../sync/outbox.ts";
import { cryptoProvider, stripe } from "../sync/stripe.ts";
import { processEvent } from "../sync/worker.ts";

export const webhook = new Hono();

// What the sync keeps of a delivery, whichever payload style the endpoint uses.
type Incoming = { id: string; type: string; created: Date; object: unknown };

// An event destination set to "Thin" sends a v2.core.event notification instead of a snapshot event. Parsed here
// only to pick the verifier; both verify the signature before anything is used.
function isThin(body: string): boolean {
  try {
    return (JSON.parse(body) as { object?: unknown } | null)?.object === "v2.core.event";
  } catch {
    return false;
  }
}

// The default tolerance (300 s) also rejects replays of an old delivery.
async function verify(body: string, signature: string, secret: string): Promise<Incoming> {
  if (isThin(body)) {
    const n = await stripe().parseEventNotificationAsync(body, signature, secret, undefined, cryptoProvider);
    // A v1 object's thin event is "v1.<snapshot event type>" and names the object in related_object. Other types
    // (v2 resources) keep their name, which the registry doesn't know, so they're ignored.
    const type = n.type.startsWith("v1.") ? n.type.slice(3) : n.type;
    const related = (n as { related_object?: { id: string } | null }).related_object ?? null;
    return { id: n.id, type, created: new Date(n.created), object: related };
  }
  const e = await stripe().webhooks.constructEventAsync(body, signature, secret, undefined, cryptoProvider);
  return { id: e.id, type: e.type, created: at(e.created), object: e.data.object };
}

// Spec §4.1.
webhook.post("/webhook", async (c) => {
  const signature = c.req.header("stripe-signature");
  if (!signature) return c.text("missing Stripe-Signature", 400);
  // The signature covers the exact bytes Stripe sent, so verify the raw text, never re-serialised JSON.
  const body = await c.req.text();
  const secret = webhookSecret();
  let event: Incoming;
  try {
    event = await verify(body, signature, secret);
  } catch (err) {
    if (err instanceof Stripe.errors.StripeSignatureVerificationError) return c.text("invalid signature", 400);
    throw err;
  }

  const ref = objectRef({ type: event.type, data: { object: event.object } });
  if (!ref) {
    log.debug("event ignored", { id: event.id, type: event.type });
    return c.json({ received: true });
  }
  // Only the event's identity and the object's ID are kept: the worker reads the object from Stripe (spec §4.2).
  // A failed insert throws, and the 500 makes Stripe deliver again.
  const isNew = await recordEvent({ id: event.id, type: event.type, ...ref, source: "webhook", created: event.created });
  if (isNew) background(`event ${event.id}`, () => backgroundSyncs.run(() => processEvent(event.id)));
  return c.json({ received: true });
});
