import { waitUntil } from "@neon/functions";
import { log } from "./lib/log.ts";
import { describeError } from "./sync/errors.ts";

// Runs `work` after the response. Logs a failure instead of rejecting, so the promise handed to waitUntil never
// rejects. Off Neon (local dev, scripts) waitUntil does nothing and the work simply runs.
export function background(label: string, work: () => Promise<unknown>): void {
  waitUntil(
    (async () => {
      try {
        await work();
      } catch (err) {
        log.error(`${label} failed`, { error: describeError(err) });
      }
    })(),
  );
}
