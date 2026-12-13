# Server hardening recipe — what it does, in English

**Plan step M11.4. The script is `scripts/harden-production.sh`. Read this
note before the script is ever run. The script is write-only for now: it
runs once, on the production server — the OVHcloud VPS-1 2027 in Gravelines
(2 vCPU, 4 GB RAM, 40 GB NVMe, £4.68/month), bought 17 Nov 2026 — at
go-live, as plan step M12.2. M12.1 provisions the server; M12.2 runs this
script on it. It never runs on the play server.**

## What it is

A fresh-install recipe. It takes a bare production server and locks it
down in five ways, then proves each one. It takes a few minutes to run
(mostly the site building). Running it twice is safe — every step checks
first and skips work that is already done. If any check fails at the end,
the script says so and stops with an error instead of pretending it
worked.

## The five measures, in plain words

1. **Key-only sign-in.** Password login over SSH is switched off, and
   the ubuntu account password is locked. You still sign in the same way
   you do today — with the key called K3. The key itself is never written
   into the script. Why the script is needed: on the play server, password
   login is effectively still ON, even though one settings file says no
   (BUG-481). Two settings files disagree, and the one that wins says
   yes — and the ubuntu account has a password set. The script writes its
   own settings file that sorts first, so it wins, and then checks with
   the server's own answer (`sshd -T`) instead of trusting a file.
2. **Firewall.** Only the front door is open: SSH (port 22). Everything
   else arriving from the internet is refused. The website itself is not
   opened as a port at all — it arrives through Cloudflare.
3. **Automatic security updates.** They are installed and switched on,
   so security fixes arrive by themselves.
4. **Database unreachable.** The database only listens on the server
   itself (localhost). It never answers the internet. This is already in
   the project's compose file; the script checks it is still true.
5. **Containers run as ordinary users.** Today both containers run as the
   all-powerful admin (root). After the script, the site runs as the
   image's `node` user and the database as its `postgres` user. This is
   the fiddly one: the site writes report files, its page cache, and the
   baked sample report, so the script gives those three folders to the
   `node` user first (and the database's own folder to `postgres`), and
   then checks the site can actually write to them. The baked folder
   needs one extra care: it also holds the sample PDF, which is printed
   once per deploy and copied into the container — and the download
   answers "not available" when the file is missing. An empty folder
   over it would hide that PDF, so the script copies the image's baked
   files into it first. If the database refuses to start as the
   `postgres` user, the script stops and says so — the fallback is to
   drop the database's user pin and re-run, since the database process
   already runs as `postgres` even without it.

## Two things found while writing it

- **BUG-481 — password login is effectively ON on the play server.**
  See measure 1 above. The play server is not changed by this build;
  the exposure there stands until go-live or a separate one-line fix.
- **BUG-482 — the site's keys are baked into the play server's image.**
  Fixed in the repo (13 Dec 2026): the project now carries a `.dockerignore`
  that keeps `.env.local` (and its swap files) out of the image. The script
  still writes its server-local `.dockerignore` where a checkout has none,
  and leaves the repo file alone where it stands — the two lists are kept
  identical. The site still gets its settings the normal way, from the
  compose file reading `.env.local` on the host.

## What the script does not do

- No secrets and no server addresses anywhere in it.
- No data loads, no loader runs, nothing in the database changed.
- It does not edit the tracked compose file. Server-local bits go in
  `docker-compose.override.yml` on the server only — the same pattern
  the play server already uses.
- It does not touch the play server, and it refuses to run without the
  `--production` flag.

## Two decisions for the reviewer

1. **Locking the ubuntu password.** After this, the only way in is the
   SSH key (or the hosting provider's console, where you can set a new
   password with `passwd ubuntu`). If you want to keep a password as a
   fallback, strike the lock step from the script before it runs.
2. **Pinning the database to the `postgres` user.** This is the one step
   that can only be proven by running it. If it fails at go-live, the
   script stops before anything else runs, and the note above gives the
   fallback.

## What cannot be proven until it runs

The production server exists (VPS-1 2027, bought 17 Nov 2026) but is not
yet provisioned (M12.1), so the end-to-end run — the build, the first
start as non-root users, and the final checks — can only be proven at
go-live, when M12.2 runs this script on it. What is proven now: the play
server's state was measured live (firewall, updates, database binding,
container users, the password-login gap, the missing `.dockerignore`),
and the script's commands were checked against those measurements.

## How to run it

On the production server (VPS-1 2027), as the ubuntu user, after the keys are
placed in `.env.local` (M12.1 provisions the server first):

```sh
sudo scripts/harden-production.sh --production
```
