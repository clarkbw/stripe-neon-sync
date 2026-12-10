import { app } from "../src/index.ts";

// A schedule-trigger delivery, as Neon sends it (@neon/functions parseTriggerDelivery's format).
export function delivery(name = "sweep") {
  const invocationId = `inv-${crypto.randomUUID()}`;
  return {
    invocationId,
    body: { version: 1, invocation_id: invocationId, trigger: { type: "schedule", id: `trigger-${name}`, name }, data: { scheduled_at: new Date().toISOString() } },
  };
}

export function trigger(path: string, d = delivery(), headers: Record<string, string> = { "x-neon-trigger-invocation-id": d.invocationId }) {
  return app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(d.body) });
}
