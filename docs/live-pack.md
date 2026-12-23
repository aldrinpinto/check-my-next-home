# The daily live pack

The critical flows, run against the PLAY site itself — the play
server, its own database, its own disks — once a day, kept very
light. Founder-approved 14 Dec 2026.

## Home and schedule

- **Runner:** `scripts/live-pack.ts`, on the play server host,
  from the checkout, under the fulfil lock:
  `flock /home/ubuntu/fulfil-reports.lock npx -y tsx scripts/live-pack.ts`
- **Schedule:** once daily, 22:00 UTC (03:30 IST), driven by the
  wrapper `~/workspace/qa-cmnh/live-pack-run.sh` on the agent VM.
  22:00 UTC sits after the founder's day (deploys happen in IST
  daytime), before the 02:17 UTC nightly Smoke run, far from the
  Sunday 03:43 UTC regression, and clear of the server's 02:00
  backup, the Friday/Saturday 03:00 monthly-cycle jobs and the
  Monday 06:30 cold probe.
- **Why the server, not GitHub Actions:** the pack reads the
  gift confirmation from the live database, captures delivery
  mail on loopback, and cleans up through direct database and
  storage access — none of which a GitHub runner can reach —
  and loopback bypasses the Cloudflare Access gate entirely,
  so no service token, no new secret and no policy change.
  The timing member already lives on the agent VM, and the
  two existing live checks (the fulfilment health check on
  server crontab, the scaling check on the agent VM) are both
  VM-side; the pack is the third member of the same family.

## Flows (in order)

1. **Landing search, timed** — type in the search box,
   suggestions appear, pick a home, the check completes.
   Suggest under 2 seconds, the golden-home check under
   60 seconds, or the run fails.
2. **Paid report, sandbox card** — 19 Birkdale Rise, bought
   with 4242 4242 4242 4242 in the Stripe test lane, fulfilled
   by the real worker, delivered, its gift link read.
3. **Gift claimed** — the Check Together gift claimed by
   confirmation, and a free report taken on it (6 Exeter
   Road). Gifted reports carry no gift link; the pack
   asserts the gifted delivery email has none.
4. **Both reports opened** through their delivery links,
   rendering.
5. **Fulfilment**, the health check's way — the real worker
   service, the delivery record standing, the stored PDF
   reading back as a real PDF, the delivery email composed,
   and the sale alert captured.

The **timing member** is not in the pack script: the cold
probe in `~/workspace/qa-cmnh/scaling-check.sh` (one cold
postcode per measurement, failure log
`~/workspace/qa-cmnh/cold-timing-failures.log`) already runs
every 30 minutes, and the daily wrapper runs one cycle of
it as the pack's timing member before invoking the script.
Nothing about cold timing is duplicated here.

## What the pack does NOT cover

- **The typed search submit.** The robot check (Turnstile)
  guards `/api/resolve`, and the real widget never completes
  in headless Chromium on this host — probed 14 Dec 2026:
  the challenge runs and runs, no token is ever produced,
  and the page answers "The robot check could not run".
  The pack navigates by picks, which need no robot check.
  The typed submit stays a manual founder check.
- **The Resend send itself.** Delivery mail, the sale alert
  and the failure notices are captured on loopback, which
  proves composition and handover to a mailer — not the
  Resend send. No real email leaves a pack run except the
  one gift-claimed notice below.

## Gates (fail-closed)

- **Buyer allowlist:** the pack only pays with
  `aldrinpinto_atp2003@yahoo.com`, the address on the
  server's `TEST_BUYER_EMAILS` allowlist (verified 14 Dec
  2026), and only when the Stripe test lane reports ready
  (test API key, webhook secret, publishable key). A
  payment with any other email would run in the live lane
  (real money); the script refuses to pay and names the
  remedy.
- **Pre-flight guard:** refuses while a real claim waits or
  a notice is pending, as the fulfilment health check does.
- **The fulfil lock:** held for the whole run, so the
  minute worker skips its pass and the pack's own
  in-process worker pass is the one that fulfils the
  pack's claims.

## Proved live (14 Dec 2026)

Hand-run on the play server, three runs: the first
failed at the card fill (the PaymentElement's inputs
render a beat after its frames land — the fill now
polls up to 30 seconds, and the start click and the
confirm submit are targeted by name, not by first in
DOM order); the second proved the whole chain but
failed the view assertion (it matched the "Detailed
Report" brand line, which is print-only and never
becomes visible — the assertion now uses the visible
address heading and the "The short version" heading);
the third ran green, exit 0, in ~49 seconds: search
suggest 904ms, check 6,945ms; paid order placed on the
sandbox card and fulfilled (PDF 725,333 bytes); gift
claimed; gifted order fulfilled (PDF 1,668,725
bytes); both reports opened through their delivery
links; every DISCARD line status=removed, and the
live tables read back to their pre-run counts.
One lesson from the second run: the order's own ref
IS its PaymentIntent id, and `provider_ref` is null
where the ref already names the payment — the script
falls back to the ref, so the payment-event rows are
removed too (the one row the second run left behind
was deleted by hand and is in the registry as such).

## Mail (what goes where)

- Delivery emails (paid + gifted), the sale alert and any
  failure notice: captured on loopback, never sent. The
  owner mailer's capture seam (`REPORT_MAILER_CAPTURE_URL`)
  was added with this pack, mirroring the report and
  notice mailers; the sale alert's PDF is recorded by
  file name only, never carried.
- Gift confirmation email: sent by the app itself to the
  claimant address — which is why the claimant is
  `livepack-claimant@example.invalid`. Resend accepts it,
  delivery fails nowhere, and the pack reads the confirm
  link from the live `gift_tokens` row instead.
- Gift-claimed notice: sent by the app itself to the buyer
  inbox for real — one test-marked email per run. No
  capture seam reaches the app process, and the app must
  keep sending real notices to real buyers.

## Test data and the discard registry

The play site stamps `is_test` on every write
(`NEXT_PUBLIC_SITE_ENV=play`), and the pack's orders
carry `test_order` too. Every record the pack creates is
printed as a DISCARD line (see `lib/live-pack-records.ts`)
and removed by the cleanup: orders, fulfilment claims,
report deliveries, delivery-log rows, payment events,
gift tokens, stored PDFs. The wrapper greps those lines
into `~/workspace/qa-cmnh/live-pack-discards.log` — the
audit trail for every test order the pack places.
Order refs are recorded from the checkout answer
(`POST /api/payments/intent`) the moment it lands,
before any success-page navigation, and cleanup
opens with a sweep adopting any test order/claim for
the pack's own emails created since the run started
that was never recorded — so a timeout after order
creation cannot orphan a test order (BUG-509). The
wrapper retries only on a genuine SSH transport
failure (exit 255); the pack's own exit 1/2 is a
verdict, returned unretried with its output kept.

### Removed by cleanup (verified against the live tables)

- `orders` rows, by ref (paid + gifted).
- `fulfilment_claims` rows, by ref.
- `report_deliveries` rows, by id.
- `order_delivery_log` rows, by order ref.
- `payment_events` rows, by PaymentIntent id.
- `gift_tokens` row, by token.
- Stored PDFs in R2, by signed DELETE (the fulfilment
  health check's shape, shared — not a second copy).

### Stays (cannot be removed)

- `journey_events` rows — the browser journey
  (page_view, check_started, check_completed,
  checkout_started, checkout_paid, gift_claimed,
  gift_redeemed) and the worker's `report_delivered`
  (two per run) and `checkout_paid`. Nothing links a
  row back to the pack's claim, so no row can be
  selectively removed. All `is_test=true` on play;
  admin counts ignore them by default.
- `search_counts` aggregates — the pack's searches
  increment the `check` counters and its purchase the
  `purchase-test` counter, all `is_test=true` on play.
  Aggregates, not removable per run; test-flagged, so
  admin counts exclude them.
- `search_last_type` — one row per postcode, last write
  wins; the pack's searches overwrite it for the golden
  postcodes, and the next real search overwrites it
  back.
- Stripe test-mode objects — the PaymentIntent and the
  test-mode payment live in Stripe's test lane, not in
  our database; segregated from live money.
- One gift-claimed email in the buyer inbox per run
  (see Mail above), test-marked.

### Deliberately NOT removed

- `bundle_cache` rows. The golden homes' bundles are
  the warm cache real visitors and the scaling check
  rely on — deleting them would make the next check
  slow. The cold probe's rotation bundles are treated
  exactly as the probe treats them (left; the monthly
  refresh invalidates them).

## Running it by hand

On the play server host, from the checkout, under the
lock:

```
flock /home/ubuntu/fulfil-reports.lock npx -y tsx scripts/live-pack.ts
```

Exit 0: the pack proved. Exit 1: a failure (the message
names it). Exit 2: the pre-flight guard found real work
pending. A cleanup failure after a proved run still
fails the run — leftovers are the point of the second
half, and the message names them for removal by hand.
The wrapper (`live-pack-run.sh`) prints one combined
report: one scaling-check cycle (the timing member)
then the flows, exit 0 only when both halves pass; a
timing TRIGGER exits 2, a pack failure exits 1, a
refused run exits 2 and names which half. Its SSH
retries once after restoring the pinned known_hosts
(the fingerprint is checked before connecting) and
logs the SSH error instead of failing silently.

## What the founder still owes

Nothing. The buyer email is already allowlisted, the
test lane is ready, no new secret and no policy change
was needed. The one genuine gap is the typed search
submit (see above) — a manual check, not a decision.
