// The fulfilment health check (BUG-443, item 1) — a
// real end-to-end proof that the fulfilment chain
// works on the play server host, run by hand (and, in
// due course, on a schedule) after the 9 Dec 2026
// incident, when a paid RM7 0AA report failed three
// times because /home/ubuntu/.cache/ms-playwright/
// was entirely missing on the host and no test caught
// it.
//
// WHAT IT PROVES: the whole fulfilment path, not a
// browser-launch check alone — a test claim (kind
// "free", test_order true) is inserted, the REAL
// worker service (getFulfilmentService + runPending,
// the same service the minute cron drives) fulfils
// it, and the script then verifies the claim reached
// "fulfilled" with a delivery id, the delivery record
// stands, the stored PDF reads back as a real PDF,
// and the delivery email was composed and handed to
// a mailer. A bare browser-launch check would have
// missed every other link in this chain; this script
// exercises all of them.
//
// NO REAL EMAIL: the delivery email is NOT sent to
// any inbox. The script starts a tiny loopback HTTP
// capture listener and points REPORT_MAILER_CAPTURE_URL
// at it BEFORE the worker is built — the report
// mailer's own harness seam (lib/server/
// report-mailer.ts: the capture implementation is
// selected before Resend, and the notice mailer reads
// the same variable), so the composed email is POSTed
// to localhost and asserted on, and nothing leaves
// the host. The claim's address is healthcheck@
// example.invalid besides: even if the capture seam
// were somehow bypassed, the fallback mailer would
// be sending to a non-routable domain, never a real
// inbox. A free claim issues no gift (D21) and fires
// no sale alert (paid only), so no other mail can
// leave this run either.
//
// CLEANUP: the test claim, its delivery record, its
// order record and delivery-log rows, and its stored
// PDF are all deleted before the script exits, so a
// run leaves no trace in production tables. The
// stored PDF lives in R2 on the play server (the
// REPORT_PDF_R2_* values stand in .env.local, and
// the incident's own RM7 0AA delivery sits under
// reports/RM70AA/ in the bucket), so the script
// removes it with a signed S3 DELETE in the storage
// seam's own signing shape — the seam itself has no
// delete, and this script deliberately does not add
// one to production code. The one exception is the
// journey-events row the worker records at delivery
// ("report_delivered") — aggregate counting with no
// link back to the claim, so it cannot be
// selectively removed; one extra count row per run
// is the known residue.
//
// SAFETY: before inserting anything the script
// refuses to run while a real claim waits
// (status 'claimed', test_order false) or while any
// order has a failure notice or sale alert pending
// for the pass's sweep — runPending drains
// oldest-first, and this check must never fulfil a
// real order through a health-check run. The check
// and the run are still two separate moments, so a
// real claim arriving in between would be fulfilled
// by the run exactly as the minute cron would fulfil
// it a moment later; the guard keeps that window to
// under a second.
//
// THE NEGATIVE PROOF: run with
// PLAYWRIGHT_BROWSERS_PATH pointed at an empty
// directory and the script exits non-zero naming the
// missing browser — the worker's warm-browser launch
// fails, the per-PDF launch fails, the claim records
// the Playwright error, and the script reports it.
//
// Usage (on the play server host, from the checkout):
//   npx -y tsx scripts/fulfilment-health-check.ts [--postcode RM7\ 0AA]
// Run it UNDER THE CRON'S OWN LOCK — the minute
// worker takes /home/ubuntu/fulfil-reports.lock with
// flock -n, and a health-check run without the lock
// races it: proven 9 Dec 2026, when a cron pass read
// the test claim while this script's own pass was
// rendering it, fulfilled it a second time (a second
// delivery, a second PDF over the same R2 key, a
// second delivery email), and re-created the order
// rows this script's cleanup had just deleted. Under
// the lock the cron's pass simply skips that minute
// and resumes the next —
//   flock /home/ubuntu/fulfil-reports.lock npx -y tsx scripts/fulfilment-health-check.ts
// The script's pre-flight guard (no real claim or
// notice pending) cannot serialize against the cron
// on its own; the lock is the mechanism, the guard
// is the backstop.
// Environment: the server's own .env.local / .env
// (DATABASE_URL, the signing secret, the storage
// configuration), exactly as scripts/fulfil-reports.ts
// reads them. Exit 0 on a proved fulfilment, 1 on any
// failure (the message names it), 2 where the
// pre-flight guard found real work pending.

import { existsSync, readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, createHmac } from "node:crypto";

function loadEnvLocal() {
  for (const name of [".env.local", ".env"]) {
    const path = join(process.cwd(), name);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const match = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (match && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2].replace(/^["']|["']$/g, "");
      }
    }
  }
}

const PREFIX = "fulfilment-health-check";
const TEST_EMAIL = "healthcheck@example.invalid";

interface CapturedMail {
  kind: string;
  to: string;
  subject: string;
}

function fail(message: string): Error {
  return new Error(`${PREFIX}: FAILED: ${message}`);
}

// A signed S3 DELETE of one R2 object —
// lib/server/report-storage.ts's r2Request signing
// in its DELETE shape (same canonical form, same
// headers, empty payload), kept in this script so
// the production seam — which has no delete — stays
// untouched. Exported for scripts/live-pack.ts, the
// daily live pack, which removes its own stored PDFs
// the same way instead of carrying a second copy of
// the signing shape. A 404 answers as deleted: the key is
// already gone, which is the state cleanup wants.
export async function deleteR2Object(
  config: {
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  },
  key: string,
): Promise<void> {
  const sha256Hex = (value: string | Uint8Array): string =>
    createHash("sha256").update(value).digest("hex");
  const hmac = (k: Buffer | string, v: string): Buffer =>
    createHmac("sha256", k).update(v, "utf8").digest();
  const endpoint = config.endpoint.replace(/\/+$/, "");
  const host = new URL(endpoint).host;
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const path = `/${config.bucket}/${encodedKey}`;
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(new Uint8Array());
  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map((name) => `${name}:${headers[name]}\n`).join("");
  const canonicalRequest = [
    "DELETE",
    path,
    "",
    canonicalHeaders,
    signedNames.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${config.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, "auto");
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  headers["Authorization"] =
    `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedNames.join(";")}, Signature=${signature}`;
  const response = await fetch(`${endpoint}${path}`, { method: "DELETE", headers });
  if (response.status === 404) return;
  if (!response.ok) throw new Error(`R2 delete answered ${response.status}`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadEnvLocal();

  const postcodeArg = argv.indexOf("--postcode");
  const postcode = postcodeArg >= 0 ? (argv[postcodeArg + 1] ?? "RM7 0AA") : "RM7 0AA";
  if (!postcode || postcode.startsWith("--")) {
    throw fail("--postcode needs a value");
  }
  const ref = `healthcheck-${Date.now()}`;
  console.log(`${PREFIX}: claim ref=${ref} postcode=${postcode}`);

  // The capture listener FIRST, and the seam pointed
  // at it before the worker (and its mailers) exist:
  // getReportMailer reads REPORT_MAILER_CAPTURE_URL
  // when the service is built, so the order here is
  // the whole test-safe delivery choice.
  const captured: CapturedMail[] = [];
  const listener: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedMail);
      } catch {
        // A malformed capture body is itself evidence:
        // the delivery assertion below fails on it.
        captured.push({ kind: "unparsable", to: "", subject: "" });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    listener.once("error", rejectListen);
    listener.listen(0, "127.0.0.1", () => resolveListen());
  });
  const capturePort = (listener.address() as { port: number }).port;
  process.env.REPORT_MAILER_CAPTURE_URL = `http://127.0.0.1:${capturePort}/capture`;
  console.log(`${PREFIX}: delivery mail captured on loopback (port ${capturePort}), nothing sent`);

  const { getDbPool } = await import("../lib/server/db");
  const { createDbFulfilmentClaimStore } = await import("../lib/server/fulfilment");
  const { getFulfilmentService } = await import("../lib/server/fulfilment-worker");
  const { createDbDeliveryStore } = await import("../lib/server/report-deliveries");
  const { getReportPdfStore } = await import("../lib/server/report-storage");
  const { resolutionForRoute } = await import("../lib/server/serve");

  const pool = getDbPool();
  const claims = createDbFulfilmentClaimStore(pool);
  const deliveries = createDbDeliveryStore(pool);
  const pdfStore = getReportPdfStore();

  // Cleanup is best-effort and runs whatever the
  // outcome: a failed run must not leave a test claim
  // waiting for the minute cron to fulfil. Failures
  // here are collected and reported, never thrown
  // over the run's own verdict.
  const cleanupProblems: string[] = [];
  let deliveryId: string | null = null;
  let pdfKey: string | null = null;
  let code = 0;
  const cleanup = async (): Promise<void> => {
    try {
      await pool.query(`DELETE FROM fulfilment_claims WHERE ref = $1`, [ref]);
    } catch (error) {
      cleanupProblems.push(
        `claim row ${ref}: ${error instanceof Error ? error.message : "delete failed"}`,
      );
    }
    if (deliveryId) {
      try {
        await pool.query(`DELETE FROM report_deliveries WHERE id = $1`, [deliveryId]);
      } catch (error) {
        cleanupProblems.push(
          `delivery row ${deliveryId}: ${error instanceof Error ? error.message : "delete failed"}`,
        );
      }
    }
    try {
      await pool.query(`DELETE FROM order_delivery_log WHERE order_ref = $1`, [ref]);
      await pool.query(`DELETE FROM orders WHERE ref = $1`, [ref]);
    } catch (error) {
      cleanupProblems.push(
        `order rows ${ref}: ${error instanceof Error ? error.message : "delete failed"}`,
      );
    }
    if (pdfKey) {
      // The PDF store seam has no delete, so the
      // script removes the object itself, by the
      // store's own backend. On this host the store
      // is R2 (REPORT_PDF_R2_* stand in .env.local —
      // the local directory holds nothing, and the
      // incident's own RM7 0AA delivery sits under
      // reports/RM70AA/ in the bucket), so the delete
      // is a signed S3 DELETE in the seam's own
      // signing shape (lib/server/report-storage.ts's
      // r2Request, copied here deliberately so the
      // production seam stays untouched). Where the
      // store is the local directory instead, the
      // file is unlinked directly.
      const r2Configured =
        process.env.REPORT_PDF_R2_ENDPOINT &&
        process.env.REPORT_PDF_R2_BUCKET &&
        process.env.REPORT_PDF_R2_ACCESS_KEY_ID &&
        process.env.REPORT_PDF_R2_SECRET_ACCESS_KEY;
      if (r2Configured) {
        try {
          await deleteR2Object(
            {
              endpoint: process.env.REPORT_PDF_R2_ENDPOINT as string,
              bucket: process.env.REPORT_PDF_R2_BUCKET as string,
              accessKeyId: process.env.REPORT_PDF_R2_ACCESS_KEY_ID as string,
              secretAccessKey: process.env.REPORT_PDF_R2_SECRET_ACCESS_KEY as string,
            },
            pdfKey,
          );
        } catch (error) {
          cleanupProblems.push(
            `stored PDF ${pdfKey}: ${error instanceof Error ? error.message : "R2 delete failed"}`,
          );
        }
      } else {
        const root = process.env.REPORT_PDF_STORAGE_DIR ?? join(tmpdir(), "cmnh-report-pdfs");
        try {
          await unlink(join(root, pdfKey));
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            cleanupProblems.push(
              `stored PDF ${pdfKey}: ${error instanceof Error ? error.message : "delete failed"}`,
            );
          }
        }
      }
    }
  };

  try {
    // Pre-flight guard: no real claim waiting, and
    // no order with a notice pending for the pass's
    // sweep — a health-check run must never do real
    // work. The queries mirror the stores' own
    // pending reads (lib/server/fulfilment.ts's
    // pending, lib/server/orders.ts's
    // listFailureNoticePending / listSaleAlertPending).
    const pendingReal = await pool.query(
      `SELECT ref FROM fulfilment_claims WHERE status = 'claimed' AND test_order = false`,
    );
    const pendingFailures = await pool.query(
      `SELECT o.ref FROM orders o
          JOIN fulfilment_claims c ON c.ref = o.ref
         WHERE o.failure_notice_sent_at IS NULL AND c.status = 'failed'`,
    );
    const pendingSaleAlerts = await pool.query(
      `SELECT ref FROM orders
        WHERE kind = 'paid' AND delivery_id IS NOT NULL AND sale_alert_sent_at IS NULL`,
    );
    const blockers = [
      ...pendingReal.rows.map((row) => `real claim waiting: ${(row as { ref: string }).ref}`),
      ...pendingFailures.rows.map(
        (row) => `failure notice pending: ${(row as { ref: string }).ref}`,
      ),
      ...pendingSaleAlerts.rows.map((row) => `sale alert pending: ${(row as { ref: string }).ref}`),
    ];
    if (blockers.length > 0) {
      console.error(
        `${PREFIX}: refusing to run — real work is pending:\n  ${blockers.join("\n  ")}`,
      );
      code = 2;
    } else {
      console.log(`${PREFIX}: pre-flight guard clear — no real claim or notice pending`);

      // Resolve the home the window route's way (a
      // client-sent address is never trusted): rung 1
      // (a single home) or rung 2 (the postcode's
      // form) only, so the claim carries exactly what
      // a free-window order would.
      const resolution = await resolutionForRoute(postcode, null).catch(() => null);
      if (!resolution || (resolution.rung !== 1 && resolution.rung !== 2)) {
        throw fail(`home-not-resolved for postcode ${postcode}`);
      }
      const claimPostcode =
        resolution.rung === 1 ? resolution.address.postcode : resolution.directory.postcode;
      // The home key the window route would carry: rung
      // 1 names a home, rung 2 carries none.
      const { homeKeyOf } = await import("../lib/bundle-cache");
      const homeKey = resolution.rung === 1 ? homeKeyOf(resolution) : null;
      console.log(
        `${PREFIX}: resolved ${claimPostcode} (rung ${resolution.rung}, homeKey ${homeKey ?? "none"})`,
      );

      const taken = await claims.claim({
        ref,
        kind: "free",
        email: TEST_EMAIL,
        postcode: claimPostcode,
        homeKey,
        testOrder: true,
      });
      if (!taken) throw fail(`test claim ${ref} could not be taken (ref collision)`);
      console.log(`${PREFIX}: test claim inserted (kind free, test_order true)`);

      // The REAL worker, the cron's own service — no
      // mock, no seam stubbed. The browser it launches
      // is the host's Playwright Chromium, exactly as
      // the 9 Dec incident's missing cache broke.
      const service = getFulfilmentService();
      const result = await service.runPending(10);
      console.log(
        `${PREFIX}: worker pass processed ${result.processed}, fulfilled ${result.fulfilled}, failed ${result.failed}`,
      );

      const after = await claims.getByRef(ref);
      if (!after) throw fail(`test claim ${ref} vanished after the worker pass`);
      deliveryId = after.deliveryId;
      if (after.status !== "fulfilled") {
        throw fail(
          `claim ${ref} did not fulfil: status=${after.status} attempts=${after.attempts} ` +
            `last_error=${after.lastError ?? "none"}`,
        );
      }
      if (!deliveryId) throw fail(`claim ${ref} fulfilled with no delivery_id`);
      console.log(
        `${PREFIX}: claim fulfilled status=${after.status} delivery_id=${deliveryId} mail_sent=${String(after.mailSent)}`,
      );

      const delivery = await deliveries.getById(deliveryId);
      if (!delivery) throw fail(`delivery record ${deliveryId} not found`);
      if (delivery.kind !== "free")
        throw fail(`delivery ${deliveryId} kind=${delivery.kind}, expected free`);
      pdfKey = delivery.pdfKey;
      const bytes = await pdfStore.get(pdfKey);
      if (!bytes || bytes.length === 0) throw fail(`stored PDF ${pdfKey} reads back empty`);
      const magic = Buffer.from(bytes.subarray(0, 5)).toString("ascii");
      if (magic !== "%PDF-")
        throw fail(`stored PDF ${pdfKey} is not a PDF (magic ${JSON.stringify(magic)})`);
      console.log(
        `${PREFIX}: stored PDF ${pdfKey} reads back (${bytes.length} bytes, %PDF- magic)`,
      );

      const deliveryMail = captured.filter(
        (mail) => mail.kind === "delivery" && mail.to === TEST_EMAIL,
      );
      if (deliveryMail.length === 0) {
        throw fail(
          `no delivery email was captured for ${TEST_EMAIL} — the claim may have been fulfilled ` +
            `outside this run (the minute cron) instead of by this script's worker pass; re-run`,
        );
      }
      console.log(
        `${PREFIX}: delivery email captured on loopback (subject ${JSON.stringify(deliveryMail[0].subject)})`,
      );

      console.log(
        `${PREFIX}: OK — ref=${ref} fulfilled delivery_id=${deliveryId} pdf=${pdfKey} (${bytes.length} bytes)`,
      );
    }
  } finally {
    await cleanup();
    listener.close();
    if (cleanupProblems.length > 0) {
      console.error(
        `${PREFIX}: cleanup incomplete — leftovers to remove by hand:\n  ${cleanupProblems.join("\n  ")}`,
      );
    }
    await pool.end().catch(() => undefined);
  }
  // A cleanup failure after a proved fulfilment still
  // fails the run: leftovers are the point of the
  // script's second half. (A pre-flight refusal, code
  // 2, inserts nothing, so its cleanup is a no-op and
  // its code stands.)
  if (code === 0 && cleanupProblems.length > 0) code = 1;
  return code;
}

// Executed directly (a hand run on the host, a cron
// line, a timer) the module runs its check; imported
// (a test, a tool) it does nothing at all —
// scripts/fulfil-reports.ts's BUG-107 entry shape.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        `${PREFIX}: ${error instanceof Error ? error.message : "the health check failed"}`,
      );
      process.exit(1);
    },
  );
}
