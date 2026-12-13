# Scaling runbook — what to do when the site gets busy

This is the "what to do when the site gets busy" page. It covers two moves
and nothing else. It is for the **production server**, which runs on
**OVHcloud** — not Hetzner. (The plan step that asked for this page says
"Hetzner"; that is wrong. The project is on OVH. This page is written for
OVH, and the plan step should be corrected to match.)

No code changes are needed for either move.

## The two moves, in short

| Problem            | Move                                | Time                                      | Cost                  |
| ------------------ | ----------------------------------- | ----------------------------------------- | --------------------- |
| The site gets slow | Move up one OVH VPS tier            | About 15 minutes                          | About £4 a month more |
| Reports queue up   | Move the database to its own server | A maintenance window — **not** 15 minutes | A second server       |

## Triggers — when to act

| Trigger                         | What it means                      | Number                   |
| ------------------------------- | ---------------------------------- | ------------------------ |
| Slow search                     | Search suggestions take too long   | Over 2 seconds           |
| Slow report                     | A full report takes too long       | Over 60 seconds          |
| Stuck reports                   | A paid report is still undelivered | 10 minutes after payment |
| Two reports timing out together | The report pipeline is backed up   | Both at once             |

Today's normal numbers, measured 13 Dec 2026: suggestions 0.03–0.14 seconds,
a full report about 3–4 seconds (flood is the slowest part, about 3 seconds).
So the triggers sit far above normal — they only fire when something is
genuinely wrong.

**Check twice before acting.** A trigger only counts if it is still over the
line on a second measurement 5 minutes later. One slow load is not a reason
to spend money and take the site down.

**Check the server is the problem before acting.** A bigger server only helps
if the server is the bottleneck:

- If all four parts of a report (flood, crime, nearby, area) are slow, it is
  probably the server.
- If only the flood part is slow, it is probably the flood data, not the
  server — resizing changes nothing.
- If only one live feed is slow (flood warnings, crime), it is probably that
  feed, not the server.
- Look at the server's CPU and memory graphs in the OVHcloud Control Panel
  before deciding.

## The robot check — who watches

Nobody watched these numbers before this page existed. Now a robot check runs
every 30 minutes and watches them for you.

- **Script:** `~/workspace/qa-cmnh/scaling-check.sh` (on this machine, not in
  the repo).
- **Schedule:** every 30 minutes (cron — see below).
- **What it does:** from the server itself, it times one search (3 tries,
  median) and two full reports at once — 19 Birkdale Rise and 6 Exeter Road
  — and counts paid reports stuck undelivered. It only reads. It never
  resizes, splits, loads, writes or stops anything.
- **Verdict:** it prints one line — `CLEAN`, or `TRIGGER` naming which
  trigger fired. A trigger is only reported if it is still over the line on a
  second measurement 5 minutes later.
- **Alert:** a `TRIGGER` reaches the founder in chat. The check never acts
  by itself: resizing spends money and briefly takes the site down, so a
  human decides.
- **Where it watches:** the play server now. It switches to the production
  server at go-live.
- **Side effects:** the check behaves like one visitor checking two homes
  every 30 minutes. It creates no orders, claims or deliveries.

### Proposed cron (to be created, not yet live)

```cron
*/30 * * * * /home/hatch/workspace/qa-cmnh/scaling-check.sh
```

### How to run the check by hand

On this machine:

```bash
~/workspace/qa-cmnh/scaling-check.sh
```

It prints `CLEAN` or `TRIGGER` with the numbers, and exits 0 for clean,
2 for a trigger, 1 if the check itself failed (for example SSH down — that
is a problem with the check, not a trigger).

### What the check measures, exactly

All of this runs on the server itself (loopback). The site sits behind
Cloudflare Access, so a curl from outside hits the login page, not the app.

Search (3 tries, median):

```bash
curl -s -o /dev/null -w "%{time_total}" --max-time 30 \
  "http://127.0.0.1:3000/api/suggest?q=tri"
```

Full report — the four check parts in parallel, for each golden home:

```bash
for part in flood crime nearby area; do
  curl -s -o /dev/null -w "%{time_total} %{http_code}" --max-time 60 \
    "http://127.0.0.1:3000/api/check/$part?postcode=CM3+2JT&home=19%7C%7CBIRKDALE+RISE" &
done
wait
```

The second home uses `postcode=E16+1GN&home=6%7C%7CEXETER+ROAD`. The
wall-clock total per home is the report time. A part that hits the 60-second
cap counts as timed out.

Stuck paid reports — paid orders with no delivery on either link, 10 or more
minutes after payment (both links verified live 13 Dec 2026: all 32 paid
orders resolve through `delivery_id` and through `order_ref`):

```sql
SELECT count(*) FROM orders o
WHERE o.kind = 'paid'
  AND o.refund_status = 'none'
  AND NOT o.test_order
  AND o.created_at < now() - interval '10 minutes'
  AND NOT EXISTS (
    SELECT 1 FROM report_deliveries d
    WHERE d.id = o.delivery_id OR d.order_ref = o.ref
  );
```

Run it with a 60-second statement timeout (never a bare count over a large
table):

```bash
docker compose exec -T db psql -U cmnh -d check_my_next_home \
  --set statement_timeout=60000 -t -A -c "<the query above>"
```

Test orders are excluded: the trigger is about buyers' paid reports, not
test activity.

## Move 1 — move up one OVH VPS tier (site slow)

**Current tier.** The play server measures 4 vCPU, 8 GB RAM, 75 GB disk,
which matches OVH's **VPS-2** (2027 range: 4 vCores, 8 GB RAM, 75 GB).
The next tier up is **VPS-3** (6 vCores, 12 GB RAM, 100 GB).

> **TODO — fill in at provisioning.** The production server does not exist
> yet. When it is built, write its exact tier here, and the next tier up
> after it. The move is always "one tier up from whatever production is
> on" — the step names are the same either way.

**Price.** OVH lists VPS-2 from $8.50 a month and VPS-3 from $12.32 a month
(checked 13 Dec 2026) — about $3.82 a month more, roughly £3–4. Confirm
the exact price in the Control Panel at the time; OVH prices vary by region
and commitment.

**Steps** (verified against OVH's current documentation, 13 Dec 2026):

1. Open the OVHcloud Control Panel and select the production server.
2. Use the one-click upgrade to the next tier up. OVH: "You can upgrade
   your configuration from the OVHcloud Control Panel, without manually
   migrating your data." Your data and IP address stay put.
3. The new size applies after a quick reboot — the site is briefly down
   while the server restarts. That is the downtime for this move.
4. Wait for the server to come back, then check the site answers and run
   the robot check by hand (`~/workspace/qa-cmnh/scaling-check.sh`) to
   confirm searches and reports are fast again.
5. If the numbers are still over the line after the upgrade, the server was
   not the bottleneck — do not upgrade again. Go back to "check the server
   is the problem" above.

About 15 minutes end to end. If the Control Panel offers no upgrade for the
server (OVH says the options depend on the range, model and datacentre),
fall back to ordering a new, larger VPS, moving the app and database across,
pointing the domain at it, and cancelling the old one — the same move as
below, minus the database split.

**Who decides:** the founder. The move spends money and briefly takes the
site down, so it is never automatic.

## Move 2 — split the database to its own server (reports queue up)

Use this when reports are queuing, not when the site is merely slow. The
database is about 90 GB (measured 11 Dec 2026) — moving it takes a while.
**Do not promise 15 minutes for this move.** Plan a maintenance window and
measure the copy speed first.

**Steps:**

1. Order a second OVH VPS. Size it with headroom above the database's
   current size — re-measure the database first, and do not order a disk
   the database barely fits on.
2. On the new server, install PostgreSQL with PostGIS, matching the
   versions in the repo's `docker-compose.yml`.
3. Copy the database across (`pg_dump` / `pg_restore`, or replication).
   Measure how long the copy takes on a trial run before the real window.
4. Point the app at the new database by changing the database address in
   the server's `.env.local` (a setting — no code changes).
5. Restart the app container (`docker compose up -d --build app`).
6. Verify: run the robot check by hand, confirm searches and reports work,
   and confirm a paid report is delivered end to end.
7. Keep the old database until the new one has run clean for a day. Only
   then remove it.
8. Update the nightly backup (`/home/ubuntu/backup-small.sh`) to cover the
   database's new home — it currently backs up the database container on
   the app server.

**Cost:** a second server, at roughly the same tier as the app server.

**Who decides:** the founder. This is a bigger job than Move 1 and it takes
the site down for the switchover — it is never automatic.

## Who does what

| Job                                                       | Who                         |
| --------------------------------------------------------- | --------------------------- |
| Watch the triggers (robot check, every 30 minutes)        | The check, on its own       |
| Verify a trigger is real and the server is the bottleneck | Muse                        |
| Decide to resize or split (spends money, causes downtime) | The founder                 |
| Carry out the move, then verify the site is back and fast | Muse, on the founder's word |
