// Prints the event types the sync handles, comma-separated: for `stripe listen --events` and the Dashboard.
import { handledEventTypes } from "../src/sync/objects/index.ts";

if (import.meta.main) console.log(handledEventTypes().join(","));
