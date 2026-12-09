// The fulfilment-claims alert (BUG-443, item 3) —
// the watch the 9 Dec 2026 RM7 0AA incident showed
// was missing.
//
// THE INCIDENT: a paid report failed three times
// because /home/ubuntu/.cache/ms-playwright/ was
// entirely missing on the play server, and the only
// signal was the fulfil log printing "processed 1,
// fulfilled 0, failed 1" every minute. Nothing
// alerted on it; the founder found it by buying a
// report himself. This script is the alert: it reads
// public.fulfilment_claims and reports (a) every
// claim in status 'failed' and (b) every claim still
// in status 'claimed' more than 10 minutes after it
// was claimed — a claim the worker has not picked up
// or keeps failing on without exhausting its
// attempts. The worker runs every minute, so a claim
// older than 10 minutes in 'claimed' is stuck, not
// merely queued.
//
// READ-ONLY BY DESIGN: this script takes NO action
// on the claims — no reclaim, no refund, no status
// change, no email of its own. It prints the report
// to stdout; the cron mail / paging that carries the
// cron's output is the alert channel.
//
// ALERT ONCE PER CLAIM: repeat runs stay silent for
// claims already reported. The reported refs are kept
// in a seen-watermark JSON file:
//
//   { "seen": { "<ref>": "<ISO timestamp first reported>" } }
//
// The watermark path comes from FULFILMENT_ALERT_SEEN_FILE
// and defaults to /home/ubuntu/.fulfilment-alert-seen.json
// — a host path, because this script runs ON THE PLAY
// SERVER HOST (it needs DATABASE_URL from the project's
// .env.local, the same file scripts/fulfil-reports.ts
// loads). To keep the watermark elsewhere, set the
// variable on the cron line, e.g.
//
//   FULFILMENT_ALERT_SEEN_FILE=/var/lib/cmnh/fulfilment-alert-seen.json
//
// (The Muse-VM-side pattern keeps such watermarks under
// ~/workspace/goals/side-hustle-search/hidden_files/ —
// that is a VM path and does NOT apply here; the cron
// runs on the server host, so the default lives on the
// host.) The watermark is written atomically (temp file
// + rename) so a cron run interrupted mid-write cannot
// leave a half-written file. A corrupt watermark is
// treated as empty (claims re-report once) rather than
// as a reason to stay silent.
//
// EXIT CODES: 0 and silent when there is nothing new
// to report; 0 with the report on stdout when there
// is; 1 on stderr when the check itself fails (the DB
// cannot be reached, DATABASE_URL is unset) — a broken
// check must not look like a clean bill of health.
//
// DRY RUN: --dry-run runs the same report + watermark
// code path against two synthetic rows (one failed,
// one stuck) instead of the live database. It proves
// the alert-once behaviour without touching the live
// table — run it twice with the same watermark path
// and the second run is silent. It never reads or
// writes the database.
//
// Usage:
//   npx -y tsx scripts/fulfilment-claims-alert.ts [--dry-run]
// Environment: the server's own .env.local / .env
// (DATABASE_URL), plus FULFILMENT_ALERT_SEEN_FILE
// (default /home/ubuntu/.fulfilment-alert-seen.json).
// Suggested cron (every 5 minutes; the worker runs
// every minute, so 5 minutes bounds the alert lag
// without spamming the mailbox on a quiet day):
//
//   */5 * * * * cd /home/ubuntu/check-my-next-home && npx -y tsx scripts/fulfilment-claims-alert.ts

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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

// A claim worth alerting on, in the alert's own terms.
// The email is deliberately NOT carried: the report
// goes out over cron mail, and support looks the
// buyer up with scripts/order-lookup.ts --ref <ref>.
interface AlertRow {
  ref: string;
  kind: string;
  postcode: string;
  attempts: number;
  lastError: string | null;
  claimedAt: Date;
  testOrder: boolean;
  reason: "failed" | "stuck";
}

// The two synthetic rows --dry-run reports. Fixed
// refs, so a second dry run against the same
// watermark proves the alert-once behaviour.
function dryRunRows(): AlertRow[] {
  const now = Date.now();
  return [
    {
      ref: "dryrun_failed_pi_example",
      kind: "paid",
      postcode: "RM7 0AA",
      attempts: 3,
      lastError: "playwright executable not found",
      claimedAt: new Date(now - 60 * 60 * 1000),
      testOrder: false,
      reason: "failed",
    },
    {
      ref: "dryrun_stuck_pi_example",
      kind: "paid",
      postcode: "CM3 2JT",
      attempts: 1,
      lastError: null,
      claimedAt: new Date(now - 25 * 60 * 1000),
      testOrder: false,
      reason: "stuck",
    },
  ];
}

// The live read: failed claims, plus claims still
// 'claimed' more than 10 minutes after they were
// claimed. One read-only query per half; no writes,
// no status change, no reclaim.
async function liveRows(pool: {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}): Promise<AlertRow[]> {
  const failed = await pool.query(
    `SELECT ref, kind, postcode, attempts, last_error, claimed_at, test_order
       FROM fulfilment_claims
      WHERE status = 'failed'
      ORDER BY claimed_at ASC`,
  );
  const stuck = await pool.query(
    `SELECT ref, kind, postcode, attempts, last_error, claimed_at, test_order
       FROM fulfilment_claims
      WHERE status = 'claimed'
        AND claimed_at < now() - interval '10 minutes'
      ORDER BY claimed_at ASC`,
  );
  const toRow = (row: Record<string, unknown>, reason: AlertRow["reason"]): AlertRow => ({
    ref: String(row.ref),
    kind: String(row.kind),
    postcode: String(row.postcode),
    attempts: Number(row.attempts),
    lastError: row.last_error === null ? null : String(row.last_error),
    claimedAt: new Date(String(row.claimed_at)),
    testOrder: row.test_order === true,
    reason,
  });
  return [
    ...(failed.rows as Record<string, unknown>[]).map((row) => toRow(row, "failed")),
    ...(stuck.rows as Record<string, unknown>[]).map((row) => toRow(row, "stuck")),
  ];
}

function readSeen(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const seen = (parsed as { seen?: unknown }).seen;
      if (seen && typeof seen === "object" && !Array.isArray(seen)) {
        const out: Record<string, string> = {};
        for (const [ref, at] of Object.entries(seen as Record<string, unknown>)) {
          if (typeof at === "string") out[ref] = at;
        }
        return out;
      }
    }
  } catch {
    // A corrupt watermark must not silence the alert:
    // fall through with an empty set and the claims
    // re-report once, on stderr's warning.
    console.error(
      `fulfilment-claims-alert: watermark ${path} is unreadable — treating it as empty and re-reporting`,
    );
  }
  return {};
}

function writeSeen(path: string, seen: Record<string, string>): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ seen }, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}

function formatRow(row: AlertRow): string {
  const ageMinutes = Math.max(0, Math.round((Date.now() - row.claimedAt.getTime()) / 60000));
  return (
    `  ${row.reason === "failed" ? "FAILED" : "STUCK"} ${row.ref}` +
    `${row.testOrder ? " (TEST)" : ""} — ${row.kind}, ${row.postcode}, ` +
    `${row.attempts} attempt${row.attempts === 1 ? "" : "s"}, ` +
    `claimed ${row.claimedAt.toISOString()} (${ageMinutes}m ago)` +
    `${row.lastError ? `, last error: ${row.lastError}` : ""}`
  );
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  loadEnvLocal();

  const dryRun = argv.includes("--dry-run");
  const seenPath =
    process.env.FULFILMENT_ALERT_SEEN_FILE ?? "/home/ubuntu/.fulfilment-alert-seen.json";

  let rows: AlertRow[];
  if (dryRun) {
    rows = dryRunRows();
  } else {
    const { getDbPool } = await import("../lib/server/db");
    const pool = getDbPool();
    try {
      rows = await liveRows(pool);
    } finally {
      await pool.end();
    }
  }

  const seen = readSeen(seenPath);
  const fresh = rows.filter((row) => !(row.ref in seen));
  if (fresh.length === 0) return 0;

  const nowIso = new Date().toISOString();
  console.log(
    `fulfilment-claims-alert: ${fresh.length} claim${fresh.length === 1 ? "" : "s"} need${
      fresh.length === 1 ? "s" : ""
    } attention${dryRun ? " (DRY RUN — synthetic rows, no live data)" : ""}`,
  );
  for (const row of fresh) console.log(formatRow(row));
  console.log(
    "  Look each ref up with: npx -y tsx scripts/order-lookup.ts --ref <ref> " +
      "(re-send / refund from there — this alert takes no action)",
  );

  for (const row of fresh) seen[row.ref] = nowIso;
  writeSeen(seenPath, seen);
  return 0;
}

// Executed directly (the cron line, a hand run) the
// module runs its pass; imported (a test, a tool) it
// does nothing at all — the fulfil-reports.ts entry
// shape (BUG-107): tsx transforms this entry to
// CommonJS, whose output format has no top-level
// await, so the work lives inside main() and the
// server machinery is imported dynamically there.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        `fulfilment-claims-alert: ${
          error instanceof Error ? error.message : "the alert check failed"
        }`,
      );
      process.exit(1);
    },
  );
}
