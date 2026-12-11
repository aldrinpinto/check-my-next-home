// Sentry's client init (BUG-416, M11.3) — Next.js
// loads this file automatically in the browser.
// initSentry is a no-op with no DSN placed, so the
// site runs exactly as before until the founder
// places one (SENTRY_DSN / NEXT_PUBLIC_SENTRY_DSN).
import { initSentry } from "./lib/sentry";

initSentry();
