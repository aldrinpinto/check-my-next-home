// Sentry's server init (BUG-416, M11.3) — loaded by
// instrumentation.ts on the nodejs runtime. initSentry
// is a no-op with no DSN placed.
import { initSentry } from "./lib/sentry";

initSentry();
