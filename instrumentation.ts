// The server instrumentation hook (BUG-416, M11.3) —
// Next.js calls register() at server start. Only the
// nodejs runtime loads the server config; the edge
// runtime is unused by this app.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
  }
}
