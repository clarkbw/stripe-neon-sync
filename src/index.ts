import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ConfigError } from "./lib/config.ts";
import { log } from "./lib/log.ts";
import { demo } from "./routes/demo.ts";
import { jobs } from "./sync/routes/jobs.ts";
import { webhook } from "./sync/routes/webhook.ts";
import { describeError } from "./sync/errors.ts";

export const app = new Hono();

// A thrown error is logged as one sanitised line on stdout and answered with a bare 500. Hono's default would write
// the raw error to stderr.
app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  log.error("unhandled error", {
    method: c.req.method,
    path: c.req.path,
    error: describeError(err),
    ...(err instanceof ConfigError ? { missing: err.missing } : {}),
  });
  return c.text("Internal Server Error", 500);
});

app.route("/stripe", webhook);
app.route("/jobs", jobs);
// Last: its routes answer 404 unless the demo is on (spec §7).
app.route("/", demo);

export default app;
