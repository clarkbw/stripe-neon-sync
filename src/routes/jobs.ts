import { parseTriggerDelivery } from "@neon/functions/triggers";
import { Hono } from "hono";
import { reconcile } from "../sync/reconcile.ts";
import { sweepDue } from "../sync/worker.ts";

// Spec §8. Neon strips client-supplied X-Neon-* headers at its edge, so the header's presence proves a trigger
// delivery; parseTriggerDelivery checks the body matches it. A thrown error answers 500 and Neon delivers again.
export const jobs = new Hono();

async function rejectUnlessTrigger(request: Request): Promise<Response | null> {
  if (!request.headers.get("x-neon-trigger-invocation-id")?.trim()) {
    return new Response("not a trigger delivery", { status: 401 });
  }
  const delivery = await parseTriggerDelivery(request);
  if (!delivery.ok) return Response.json({ error: delivery.error }, { status: 400 });
  return null;
}

jobs.post("/sweep", async (c) => {
  const rejected = await rejectUnlessTrigger(c.req.raw);
  if (rejected) return rejected;
  return c.json(await sweepDue());
});

jobs.post("/reconcile", async (c) => {
  const rejected = await rejectUnlessTrigger(c.req.raw);
  if (rejected) return rejected;
  return c.json(await reconcile());
});
