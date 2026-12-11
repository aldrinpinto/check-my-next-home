// The Sentry seam (BUG-416, plan step M11.3; founder,
// 11 Dec 2026: wire it "with tagging").
//
// One module owns every Sentry decision, so the wiring
// can be pinned by test:
//
//   - the environment tag reads NEXT_PUBLIC_SITE_ENV —
//     the codebase's own environment name (lib/site.ts):
//     only "production" is the real site, everything
//     else (play, local, unset) is "play". Never
//     hardcoded to one site.
//   - the DSN comes from the environment only: the
//     server reads SENTRY_DSN, the browser reads the
//     NEXT_PUBLIC_SENTRY_DSN inlined at build time.
//     With no DSN placed, initSentry is a no-op and
//     Sentry stays dormant — the site behaves exactly
//     as before, and nothing claims otherwise.
//   - error tracking only: no performance tracing
//     (tracesSampleRate 0). The SDK sends no PII by
//     default, and v11 has no sendDefaultPii switch to
//     set — the default stands, so nothing here opts
//     into PII.
//   - the "Script error." path (BUG-376) is wired by
//     the SDK's own global handlers once init runs:
//     init deliberately leaves the default integrations
//     alone, so the next uncaught error or unhandled
//     rejection is captured with its stack whenever the
//     browser exposes an Error object for it. A true
//     cross-origin "Script error." has no Error object
//     by browser design — no stack exists anywhere for
//     it — and Sentry records the event with whatever
//     context the browser does expose.
//   - beforeSend scrubs what Sentry receives under the
//     same no-address rule as the journey record: a
//     message carrying a full postcode or an email is
//     withheld, and a page URL is reduced to its route
//     pattern, so no address, postcode or email ever
//     reaches a third party.

import * as Sentry from "@sentry/nextjs";
// v11 calls Sentry's own event type ErrorEvent (it
// extends Event); the DOM's ErrorEvent is a different
// type, and the import below shadows it here.
import type { ErrorEvent } from "@sentry/nextjs";

import { messageCarriesContactDetails, routePatternOf } from "./journey-events";

export type SentryEnvironment = "play" | "production";

// The Sentry environment tag: only "production" is the
// real site; everything else is a test environment —
// the same line lib/site.ts draws (isProductionEnv).
export function sentryEnvironment(
  env: string | undefined = process.env.NEXT_PUBLIC_SITE_ENV,
): SentryEnvironment {
  return env === "production" ? "production" : "play";
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

// The DSN, from the environment only. The browser can
// only see NEXT_PUBLIC_ names (inlined at build time);
// the server reads SENTRY_DSN. Both lines carry the
// same value; either alone configures Sentry.
export function sentryDsn(): string | undefined {
  return nonEmpty(process.env.NEXT_PUBLIC_SENTRY_DSN) ?? nonEmpty(process.env.SENTRY_DSN);
}

export function isSentryConfigured(): boolean {
  return sentryDsn() !== undefined;
}

const WITHHELD = "[withheld: message carried an address, postcode or email]";

function scrubText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return messageCarriesContactDetails(value) ? WITHHELD : value;
}

// The beforeSend scrub, exported for tests: withhold
// any message or exception value carrying an address,
// postcode or email (the stack survives — only the
// offending text is replaced); reduce a page URL to
// its route pattern; drop breadcrumbs carrying contact
// details. Never drops the event itself.
export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  const scrubbed: ErrorEvent = { ...event };
  if (typeof scrubbed.message === "string") {
    scrubbed.message = scrubText(scrubbed.message);
  }
  const values = scrubbed.exception?.values;
  if (values) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: values.map((value) => ({ ...value, value: scrubText(value.value) })),
    };
  }
  const url = scrubbed.request?.url;
  if (typeof url === "string") {
    try {
      const parsed = new URL(url);
      scrubbed.request = {
        ...scrubbed.request,
        url: `${parsed.origin}${routePatternOf(parsed.pathname)}`,
      };
    } catch {
      const request = { ...scrubbed.request };
      delete request.url;
      scrubbed.request = request;
    }
  }
  if (scrubbed.breadcrumbs) {
    scrubbed.breadcrumbs = scrubbed.breadcrumbs.filter((crumb) => {
      const dataUrl = crumb.data?.url;
      return (
        !messageCarriesContactDetails(crumb.message ?? "") &&
        !messageCarriesContactDetails(typeof dataUrl === "string" ? dataUrl : "")
      );
    });
  }
  return scrubbed;
}

// Initialise Sentry when a DSN is placed; a no-op
// otherwise. Returns whether Sentry is live. The
// default integrations are left alone on purpose:
// GlobalHandlers is what captures the next page error.
export function initSentry(): boolean {
  const dsn = sentryDsn();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment: sentryEnvironment(),
    tracesSampleRate: 0,
    beforeSend: (event) => scrubSentryEvent(event),
  });
  return true;
}
