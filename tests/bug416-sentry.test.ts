import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/nextjs", () => ({ init: vi.fn() }));

import * as Sentry from "@sentry/nextjs";
import { messageCarriesContactDetails } from "../lib/journey-events";
import {
  initSentry,
  isSentryConfigured,
  scrubSentryEvent,
  sentryDsn,
  sentryEnvironment,
} from "../lib/sentry";

// BUG-416 (M11.3) — Sentry wiring with environment
// tagging (founder, 11 Dec 2026: "lets do it with
// tagging"). Pins: the environment tag (play vs
// production, from NEXT_PUBLIC_SITE_ENV), the dormant
// behaviour with no DSN, init with a DSN, the
// no-address scrub on what Sentry receives, and the
// config files that switch init on. The "Script
// error." path (BUG-376) is wired by the SDK's own
// global handlers once init runs — the init pins
// below are the proof the path is live, and no pin
// here disables those handlers.

const ENV_KEYS = ["NEXT_PUBLIC_SITE_ENV", "NEXT_PUBLIC_SENTRY_DSN", "SENTRY_DSN"] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  vi.clearAllMocks();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("sentryEnvironment", () => {
  it("tags production only when NEXT_PUBLIC_SITE_ENV is production", () => {
    expect(sentryEnvironment("production")).toBe("production");
  });

  it("tags play for play, for an unset name and for anything else", () => {
    expect(sentryEnvironment("play")).toBe("play");
    expect(sentryEnvironment(undefined)).toBe("play");
    expect(sentryEnvironment("")).toBe("play");
    expect(sentryEnvironment("staging")).toBe("play");
  });

  it("reads NEXT_PUBLIC_SITE_ENV from the environment by default", () => {
    process.env.NEXT_PUBLIC_SITE_ENV = "production";
    expect(sentryEnvironment()).toBe("production");
    process.env.NEXT_PUBLIC_SITE_ENV = "play";
    expect(sentryEnvironment()).toBe("play");
  });
});

describe("sentryDsn", () => {
  it("reads the client DSN first", () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://client-dsn@o0.ingest.sentry.io/1";
    process.env.SENTRY_DSN = "https://server-dsn@o0.ingest.sentry.io/1";
    expect(sentryDsn()).toBe("https://client-dsn@o0.ingest.sentry.io/1");
  });

  it("falls back to the server DSN", () => {
    process.env.SENTRY_DSN = "https://server-dsn@o0.ingest.sentry.io/1";
    expect(sentryDsn()).toBe("https://server-dsn@o0.ingest.sentry.io/1");
  });

  it("treats an empty or blank DSN as unset", () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "   ";
    process.env.SENTRY_DSN = "";
    expect(sentryDsn()).toBeUndefined();
  });

  it("is undefined when no DSN is placed", () => {
    expect(sentryDsn()).toBeUndefined();
  });
});

describe("isSentryConfigured", () => {
  it("is false with no DSN and true with one", () => {
    expect(isSentryConfigured()).toBe(false);
    process.env.SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    expect(isSentryConfigured()).toBe(true);
  });
});

describe("initSentry", () => {
  it("stays dormant with no DSN: no init call, false back", () => {
    expect(initSentry()).toBe(false);
    expect(Sentry.init).not.toHaveBeenCalled();
  });

  it("initialises with the DSN and the play tag on the play site", () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    process.env.NEXT_PUBLIC_SITE_ENV = "play";
    expect(initSentry()).toBe(true);
    expect(Sentry.init).toHaveBeenCalledTimes(1);
    const options = (Sentry.init as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as {
      dsn: string;
      environment: string;
      tracesSampleRate: number;
      beforeSend: unknown;
    };
    expect(options.dsn).toBe("https://x@o0.ingest.sentry.io/1");
    expect(options.environment).toBe("play");
    expect(options.tracesSampleRate).toBe(0);
    expect(typeof options.beforeSend).toBe("function");
  });

  it("initialises with the production tag when the site env says production", () => {
    process.env.SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    process.env.NEXT_PUBLIC_SITE_ENV = "production";
    expect(initSentry()).toBe(true);
    const options = (Sentry.init as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as {
      environment: string;
    };
    expect(options.environment).toBe("production");
  });

  it("leaves the SDK's global error handlers alone, so the next Script error. is captured", () => {
    process.env.SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    initSentry();
    const options = (Sentry.init as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as {
      integrations?: unknown;
    };
    // No integrations override: the defaults (GlobalHandlers
    // included) stay, and the SDK's own window.onerror /
    // unhandledrejection capture is what carries the next
    // "Script error." — with a stack whenever the browser
    // exposes an Error object for it.
    expect(options.integrations).toBeUndefined();
  });
});

describe("messageCarriesContactDetails", () => {
  it("spots a full postcode and an email, and lets an outward code pass", () => {
    expect(messageCarriesContactDetails("failed at CM3 2JT")).toBe(true);
    expect(messageCarriesContactDetails("write to a@b.co")).toBe(true);
    expect(messageCarriesContactDetails("failed in CM3")).toBe(false);
    expect(messageCarriesContactDetails("Script error.")).toBe(false);
  });
});

describe("scrubSentryEvent", () => {
  it("leaves a clean event alone, keeping its page URL", () => {
    const event = {
      type: undefined,
      message: "Script error.",
      request: { url: "https://checkmynexthome.co.uk/shortlist" },
    };
    expect(scrubSentryEvent(event)).toEqual(event);
  });

  it("withholds a message carrying a postcode instead of sending it", () => {
    const event = { type: undefined, message: "fetch failed for CM3 2JT" };
    const scrubbed = scrubSentryEvent(event);
    expect(scrubbed.message).not.toContain("CM3 2JT");
    expect(scrubbed.message).toContain("withheld");
  });

  it("withholds an exception value carrying an email and keeps the stack", () => {
    const event = {
      type: undefined,
      exception: {
        values: [
          {
            type: "TypeError",
            value: "write to a@b.co",
            stacktrace: { frames: [{ filename: "app.js", lineno: 1 }] },
          },
        ],
      },
    };
    const scrubbed = scrubSentryEvent(event);
    const value = scrubbed.exception?.values?.[0];
    expect(value?.value).not.toContain("a@b.co");
    expect(value?.value).toContain("withheld");
    expect(value?.type).toBe("TypeError");
    expect(value?.stacktrace?.frames).toHaveLength(1);
  });

  it("reduces a postcode-bearing page URL to its route pattern", () => {
    const event = {
      type: undefined,
      request: { url: "https://checkmynexthome.co.uk/search/home?x=CM3%202JT" },
    };
    const scrubbed = scrubSentryEvent(event);
    expect(scrubbed.request?.url).toBe("https://checkmynexthome.co.uk/search/home");
    expect(scrubbed.request?.url).not.toContain("CM3");
  });

  it("drops a breadcrumb carrying a postcode and keeps the clean ones", () => {
    const event = {
      type: undefined,
      breadcrumbs: [
        { message: "clicked search" },
        { message: "fetch failed for CM3 2JT" },
        { message: "navigated", data: { url: "https://x.co/a@b.co" } },
      ],
    };
    const scrubbed = scrubSentryEvent(event);
    expect(scrubbed.breadcrumbs).toHaveLength(1);
    expect(scrubbed.breadcrumbs?.[0]?.message).toBe("clicked search");
  });
});

describe("config files", () => {
  it("the client instrumentation calls init when a DSN is placed", async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    process.env.NEXT_PUBLIC_SITE_ENV = "play";
    vi.resetModules();
    await import("../instrumentation-client");
    const FreshSentry = await import("@sentry/nextjs");
    expect(FreshSentry.init).toHaveBeenCalledTimes(1);
    const options = (FreshSentry.init as unknown as { mock: { calls: unknown[][] } }).mock
      .calls[0][0] as { environment: string };
    expect(options.environment).toBe("play");
  });

  it("the client instrumentation stays dormant with no DSN", async () => {
    vi.resetModules();
    await import("../instrumentation-client");
    const FreshSentry = await import("@sentry/nextjs");
    expect(FreshSentry.init).not.toHaveBeenCalled();
  });

  it("the server instrumentation registers init on the nodejs runtime only", async () => {
    process.env.SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    process.env.NEXT_PUBLIC_SITE_ENV = "play";
    process.env.NEXT_RUNTIME = "nodejs";
    vi.resetModules();
    const instrumentation = await import("../instrumentation");
    await instrumentation.register();
    const FreshSentry = await import("@sentry/nextjs");
    expect(FreshSentry.init).toHaveBeenCalledTimes(1);
  });

  it("the server instrumentation does nothing off the nodejs runtime", async () => {
    process.env.SENTRY_DSN = "https://x@o0.ingest.sentry.io/1";
    delete process.env.NEXT_RUNTIME;
    vi.resetModules();
    const instrumentation = await import("../instrumentation");
    await instrumentation.register();
    const FreshSentry = await import("@sentry/nextjs");
    expect(FreshSentry.init).not.toHaveBeenCalled();
  });
});
