// Everything the sync needs from the app around it, and the only file in src/sync/ that imports from outside it.
// To adopt the sync, copy src/sync/ into your app and point these at your own modules:
//   db()          a Drizzle node-postgres database (any schema object; the sync uses only the query builder)
//   log           { debug, info, warn, error }(message, fields?)
//   background()  (label, work) => void: run work after the response (waitUntil), never rejecting
//   stripeConfig  () => { stripeSecretKey, maxNetworkRetries }
//   webhookSecret () => the endpoint's signing secret; throw when unset, so the webhook answers 500
export { background } from "../background.ts";
export { db } from "../db/client.ts";
export { config as stripeConfig, webhookSecret } from "../lib/config.ts";
export { log } from "../lib/log.ts";
