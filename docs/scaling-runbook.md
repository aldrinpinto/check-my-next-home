# Scaling runbook — what to do when the site gets busy

This is the "what to do when the site gets busy" page. It covers two moves
and nothing else. It is for the **production server**, which runs on
**OVHcloud** — not Hetzner.

No code changes are needed for either move.

## The two moves, in short

| Problem            | Move                                     | Time                                                                            | Cost                  |
| ------------------ | ---------------------------------------- | ------------------------------------------------------------------------------- | --------------------- |
| The site gets slow | Move up one OVH VPS tier (VPS-2 → VPS-3) | 15 minutes if the panel offers the upgrade; an evening if it needs a new server | About £2 a month more |
| Reports queue up   | Move the database to its own server      | A maintenance window — **not** 15 minutes                                       | A second server       |

## Triggers — when to act

| Trigger                         | What it means                      | Number                   |
| ------------------------------- | ---------------------------------- | ------------------------ |
| Slow search                     | Search suggestions take too long   | Over 2 seconds           |
| Slow report                     | A full report takes too long       | Over 60 seconds          |
| Stuck reports                   | A paid report is still undelivered | 10 minutes after payment |
| Two reports timing out together | The report pipeline is backed up   | Both at once             |

Today's normal numbers, measured 15 Dec 2026: suggestions about 0.06 seconds
(median), a warm full report about 7.6 seconds, a cold full report 11.8–17.8
seconds (flood is the slowest part, 11–18 seconds cold). So the triggers sit
far above normal — they only fire when something is genuinely wrong.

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
every 6 hours and watches them for you. It ran every 30 minutes from 13 Dec
2026 until 15 Dec 2026, when the founder moved it to every 6 hours.

- **Script:** `~/workspace/qa-cmnh/scaling-check.sh` (on this machine, not in
  the repo).
- **Schedule:** every 6 hours (see below).
- **What it does:** from the server itself, it times one search (3 tries,
  median) and two full reports at once — 19 Birkdale Rise and 6 Exeter Road
  — and counts paid reports stuck undelivered. Each cycle also times one
  never-checked postcode (the cold probe): its street search against the
  2-second limit and its full check against the 60-second limit, timed per
  part. It only reads. It never resizes, splits, loads, writes or stops
  anything.
- **Verdict:** it prints one line — `CLEAN`, or `TRIGGER` naming which
  trigger fired. A trigger is only reported if it is still over the line on a
  second measurement 5 minutes later.
- **Alert:** a `TRIGGER` reaches the founder in chat. The check never acts
  by itself: resizing spends money and briefly takes the site down, so a
  human decides.
- **Where it watches:** the play server now. It switches to the production
  server at go-live.
- **Side effects:** the check behaves like one visitor checking two homes
  every 6 hours, plus one cold postcode. It creates no orders, claims or
  deliveries.

### The schedule (live since 13 Dec 2026)

The check runs every 6 hours (every 30 minutes from 13 Dec 2026 until
15 Dec 2026). It is run by a scheduled job on this machine, not by a server
crontab line.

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

**Current tier.** The production server already exists: **OVHcloud VPS-2
2027** — 4 vCores, 8 GB RAM, 75 GB NVMe, in Gravelines — £8.88 a month
including VAT. It was bought 17 Nov 2026 as a VPS-1 (order 263748335,
£4.68 a month) and has since moved up to VPS-2. The next tier up is
**VPS-3 2027** — about £10.81 a month, roughly £2 a month more than VPS-2.

**Watch out — OVH's own pages disagree about whether this upgrade is
possible.** OVH's documentation FAQ says you can upgrade from the Control
Panel without migrating data. But the FAQ on OVH's VPS product page says
the one-click upgrade is for VPS in US regions only, and that "VPS ordered
in data centers outside the United States cannot be modified or upgraded
after delivery". Gravelines is outside the US. So do not assume the
15-minute upgrade — check the Control Panel first, and expect the
new-server path:

**Branch A — the panel offers the upgrade.** Take it: one click, no data
migration, your data and IP address stay put. The new size applies after a
quick reboot — the site is briefly down while the server restarts. About
15 minutes end to end. Then verify below.

**Branch B — the panel offers no upgrade (expected for Gravelines).**
Order a new VPS-3 in Gravelines, move the app and the database across,
point the domain at the new server, and cancel the VPS-2. This is a
migration, not a 15-minute job — plan an evening, and measure the copy
speed first. The steps are the same shape as Move 2's steps 2–7, minus the
split.

**The database does not fit on the system disk.** The database is about
90 GB in total (measured live 13 Dec 2026). Since the 15 Dec 2026
move-back it is split: about 37 GB on the main disk and about 56 GB plus
5 GB on the 200 GB additional disk — the 75 GB system disk could not hold
it whole. VPS-2's 75 GB disk cannot hold a 90 GB database, so at
provisioning the production database needs an additional disk, like play's.
Whichever branch Move 1 takes, the additional disk's contents move with
the database — do not leave them behind.

**Measure disk speed before moving tables.** The main disk reads at about
1.3 GB/s and the additional disk at about 133 MB/s (measured 14 Dec 2026)
— the additional disk is about 10 times slower. Table placement decides
check speed: the flood tables stay on the additional disk by decision, not
by accident, because they do not fit on the main disk. Never move tables
between disks on capacity alone without measuring the speed first.

**Verify after either branch:**

1. Wait for the server to come back, then check the site answers and run
   the robot check by hand (`~/workspace/qa-cmnh/scaling-check.sh`) to
   confirm searches and reports are fast again.
2. If the numbers are still over the line after the move, the server was
   not the bottleneck — do not move up again. Go back to "check the server
   is the problem" above.

**Who decides:** the founder. The move spends money and takes the site
down (briefly for Branch A, longer for Branch B), so it is never
automatic.

## Move 2 — split the database to its own server (reports queue up)

Use this when reports are queuing, not when the site is merely slow. The
database is about 90 GB (measured 11 Dec 2026) — moving it takes a while.
**Do not promise 15 minutes for this move.** Plan a maintenance window and
measure the copy speed first.

**Steps:**

1. Order a second OVH VPS. Size it with headroom above the database's
   current size — the database is 90 GB (measured live 13 Dec 2026), so
   the database server needs well over 100 GB of disk. A VPS-2's 75 GB
   disk alone would not hold it: order VPS-3 or above, or add an
   additional disk as the play server does. Re-measure the database
   before ordering.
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
| Watch the triggers (robot check, every 6 hours)           | The check, on its own       |
| Verify a trigger is real and the server is the bottleneck | Muse                        |
| Decide to resize or split (spends money, causes downtime) | The founder                 |
| Carry out the move, then verify the site is back and fast | Muse, on the founder's word |
