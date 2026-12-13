#!/usr/bin/env bash
# Check My Next Home — server hardening recipe (plan step M11.4).
#
# What this is:
#   A fresh-install recipe for the PRODUCTION server — the OVHcloud VPS-1
#   2027 in Gravelines (2 vCPU, 4 GB RAM, 40 GB NVMe). It locks the server
#   down in five ways, then proves each one. It is run ONCE, on that
#   server, at go-live — plan step M12.2 ("Run the hardening script +
#   install the system") — never on the play server.
#
# How to run it (on the production server, VPS-1 2027, as the ubuntu user):
#   sudo scripts/harden-production.sh --production
#
# The five measures (plan step M11.4):
#   1. Key-only SSH login (password authentication off).
#   2. Firewall active, only port 22/tcp open to the internet.
#   3. Automatic security updates installed and enabled.
#   4. Database unreachable from the internet (localhost only).
#   5. Both containers (cmnh-app, cmnh-db) run as non-root users.
#
# The script is idempotent: running it twice is safe — every step checks
# the current state first and skips work that is already done. It verifies
# each measure at the end and exits non-zero if any check fails.
#
# What it does NOT do:
#   - No secrets and no server addresses anywhere in this file.
#     The SSH key is referred to by name only (K3); the key itself is
#     never written here, and no password or token is either.
#   - No loaders, no data loads, no database contents changed.
#   - It does not edit the tracked docker-compose.yml. Server-local bits
#     (container users, writable volumes) go in docker-compose.override.yml,
#     which is untracked and lives on the server only — the same pattern
#     the play server already uses.
#   - It never runs on the play server. The --production flag is the
#     guard: without it the script refuses to do anything.
set -euo pipefail

# ---------- helpers ----------
say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

FAILURES=0
ok() { printf 'PASS: %s\n' "$1"; }
bad() { printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); }

# write_file_if_changed <path> <tmpfile> [sudo]
# Replace <path> with <tmpfile> only when the content differs; back the
# old file up first. Pass "sudo" as $3 for root-owned paths.
write_file_if_changed() {
  local path="$1" tmp="$2" use_sudo="${3:-}"
  if [ -f "$path" ] && cmp -s "$tmp" "$path"; then
    say "already correct: $path"
    return 0
  fi
  if [ -f "$path" ]; then
    if [ -n "$use_sudo" ]; then
      sudo cp "$path" "${path}.bak-$(date +%Y%m%d%H%M%S)"
    else
      cp "$path" "${path}.bak-$(date +%Y%m%d%H%M%S)"
    fi
    say "backed up existing $path"
  fi
  if [ -n "$use_sudo" ]; then
    sudo tee "$path" < "$tmp" >/dev/null
  else
    cp "$tmp" "$path"
  fi
  say "wrote $path"
}

# env_has <NAME> — true when NAME=<non-empty> is set in .env.local.
# Only the name is ever read; values are never printed.
env_has() {
  local name="$1" line value
  line=$(grep -E "^${name}=" .env.local 2>/dev/null | tail -n 1 || true)
  [ -n "$line" ] || return 1
  value="${line#*=}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  [ -n "$value" ]
}

# volume_name <short> — the real Docker volume name for a compose volume,
# resolved from `docker compose config` (compose prefixes it with the
# project name, e.g. check-my-next-home_cmnh-pgdata).
volume_name() {
  local short="$1" name
  name=$(sudo docker compose --env-file .env.local config 2>/dev/null \
    | awk -v s="  ${short}:" '$0 == s { getline; print $2; exit }')
  [ -n "$name" ] || die "could not resolve volume $short from docker compose config"
  printf '%s' "$name"
}

# chown_volume <short> <uid:gid> — create the volume if needed, then set
# its owner so a non-root container user can write to it.
chown_volume() {
  local short="$1" owner="$2" real
  real=$(volume_name "$short")
  sudo docker volume create "$real" >/dev/null
  sudo docker run --rm -v "${real}:/mnt" node:22-alpine chown "$owner" /mnt
  say "volume $real owned by $owner"
}

# ---------- guards ----------
[ "${1:-}" = "--production" ] || {
  say "Usage: sudo scripts/harden-production.sh --production"
  say "This recipe runs once, on the fresh PRODUCTION server, at go-live."
  say "It never runs on the play server. Pass --production to confirm."
  exit 2
}
[ "$(id -u)" -ne 0 ] || die "run as the ubuntu user (with sudo), not as root"
sudo -n true 2>/dev/null || die "passwordless sudo is required (ubuntu on a fresh OVH image has it)"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
say "repo checkout: $REPO_ROOT"

TMPDIR_WORK="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

# ---------- preconditions ----------
grep -qi '^ID=ubuntu' /etc/os-release 2>/dev/null \
  || die "this recipe is written for Ubuntu; /etc/os-release does not say Ubuntu"
[ -f .env.local ] || die ".env.local is missing — the founder places the keys first (see the note)"
env_has TURNSTILE_SECRET_KEY || die "TURNSTILE_SECRET_KEY is missing or empty in .env.local"
env_has POSTGRES_PASSWORD || die "POSTGRES_PASSWORD is missing or empty in .env.local"
say "preconditions OK: Ubuntu, sudo, .env.local with the two required keys present"

sudo apt-get update -qq
if ! command -v docker >/dev/null 2>&1; then
  say "installing docker.io ..."
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io
fi
sudo systemctl enable --now docker
if ! command -v ufw >/dev/null 2>&1; then
  say "installing ufw ..."
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ufw
fi
if ! command -v curl >/dev/null 2>&1; then
  say "installing curl ..."
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y curl
fi
if ! command -v ss >/dev/null 2>&1; then
  say "installing iproute2 (for ss) ..."
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iproute2
fi

# ---------- 1. Key-only SSH ----------
# sshd takes the FIRST value it sees. sshd_config includes
# /etc/ssh/sshd_config.d/*.conf at line 24, and the drop-ins are read in
# lexical order — so a file sorting before 50-cloud-init.conf wins over
# its 'PasswordAuthentication yes'. That is why the play server ended up
# with password login effectively ON even though 60-cloudimg-settings.conf
# says no (BUG-481). This file is the fix: it sorts first, so it wins.
cat > "$TMPDIR_WORK/00-cmnh-hardening.conf" <<'EOF'
# Check My Next Home hardening (M11.4), written by scripts/harden-production.sh.
# Sorts first in sshd_config.d, and sshd takes the first value it sees,
# so these lines win over 50-cloud-init.conf and 60-cloudimg-settings.conf.
PasswordAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
KbdInteractiveAuthentication no
EOF
write_file_if_changed /etc/ssh/sshd_config.d/00-cmnh-hardening.conf \
  "$TMPDIR_WORK/00-cmnh-hardening.conf" sudo
sudo sshd -t
sudo systemctl reload sshd
say "sshd config reloaded"
if [ "$(sudo passwd -S ubuntu | awk '{print $2}')" = "L" ]; then
  say "ubuntu password already locked"
else
  # Key login still works after this; only password login for the account
  # is removed. The note explains how to restore it from the console.
  sudo passwd -l ubuntu
  say "locked the ubuntu account password (SSH key login still works)"
fi

# ---------- 2. Firewall: only port 22 ----------
sudo ufw allow 22/tcp >/dev/null
sudo ufw --force enable >/dev/null
say "ufw enabled with 22/tcp allowed"

# ---------- 3. Automatic security updates ----------
if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
  say "installing unattended-upgrades ..."
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y unattended-upgrades
fi
sudo systemctl enable --now unattended-upgrades
say "unattended-upgrades enabled"

# ---------- 4 + 5a. .dockerignore: never bake secrets into the image ----------
# BUG-482: the repo now carries a .dockerignore (this fix), and the play
# image no longer contains /app/.env.local. This server-local write stays
# as the fallback for a checkout without one — it writes the same list,
# and where the repo file already stands it leaves it alone. The running
# containers still get their settings from the compose environment, which
# reads .env.local on the host.
if [ -f .dockerignore ] && grep -q "^\.env\.local$" .dockerignore; then
  say ".dockerignore already present — leaving it"
else
  cat > "$TMPDIR_WORK/.dockerignore" <<'EOF'
# Server-local, written by scripts/harden-production.sh (M11.4). Never commit.
# Keeps host secrets out of the built image; runtime settings still arrive
# through the compose environment, which reads .env.local on the host.
.env.local
.env*.local
.git
.github
node_modules
.next
out
test-results
*.log
*.swp
EOF
  write_file_if_changed .dockerignore "$TMPDIR_WORK/.dockerignore"
fi

# ---------- 5b. Server-local compose override: non-root containers ----------
# The image ships no non-root default for the app (node:22-alpine has a
# `node` user, uid 1000, which the override uses), and the postgres image
# runs its server as `postgres`, uid 999. The three app paths the site
# writes to at runtime get named volumes owned by uid 1000; the database
# volume gets uid 999. The tracked docker-compose.yml is never edited.
cat > "$TMPDIR_WORK/docker-compose.override.yml" <<'EOF'
# Server-local override (production only, not in git) — written by
# scripts/harden-production.sh (M11.4). Same pattern as the play server's
# override: the tracked docker-compose.yml is never edited.
services:
  app:
    # The app runs as the image's `node` user (uid 1000), not root.
    user: "1000:1000"
    environment:
      REPORT_PDF_STORAGE_DIR: /data/report-pdfs
    volumes:
      - cmnh-report-pdfs:/data/report-pdfs
      - cmnh-next-cache:/app/.next/cache
      - cmnh-baked:/app/baked
  db:
    # The database runs as the image's `postgres` user (uid 999), not root.
    user: "999:999"
volumes:
  cmnh-report-pdfs:
  cmnh-next-cache:
  cmnh-baked:
EOF
write_file_if_changed docker-compose.override.yml \
  "$TMPDIR_WORK/docker-compose.override.yml"
sudo docker compose --env-file .env.local config -q \
  || die "docker compose config failed — the override is invalid"

# ---------- 5c. Build, then give the volumes to their owners ----------
say "building the app image (takes a few minutes) ..."
sudo docker compose --env-file .env.local build
APP_IMAGE="$(sudo docker compose --env-file .env.local images -q app 2>/dev/null || true)"
[ -n "$APP_IMAGE" ] || die "could not find the built app image"
chown_volume cmnh-pgdata 999:999
chown_volume cmnh-report-pdfs 1000:1000
chown_volume cmnh-next-cache 1000:1000
# The baked dir is special: the sample PDF is printed once per deploy,
# host-side, and copied into the container — and the route answers 503
# when the file is missing (BUG-270). An empty volume over /app/baked
# would hide any PDF the image carries, so copy the image's baked files
# into the volume first, then give it to uid 1000. On a fresh clone the
# image's baked dir is empty (it is gitignored), so this copies nothing —
# the per-deploy print step still lands the PDF afterwards, and the
# container-start bake still writes the view and body into the volume.
BAKED_VOL="$(volume_name cmnh-baked)"
sudo docker volume create "$BAKED_VOL" >/dev/null
sudo docker run --rm -v "${BAKED_VOL}:/mnt" --entrypoint sh "$APP_IMAGE" -c \
  'cp -a /app/baked/. /mnt/ 2>/dev/null || true'
sudo docker run --rm -v "${BAKED_VOL}:/mnt" node:22-alpine chown 1000:1000 /mnt
say "volume $BAKED_VOL pre-populated from the image, owned by 1000:1000"

# ---------- bring the stack up ----------
say "starting the stack ..."
sudo docker compose --env-file .env.local up -d

# ---------- verify: every measure must PASS, or the script fails ----------
say ""
say "verifying the five measures ..."

if [ "$(sudo sshd -T 2>/dev/null | awk '$1 == "passwordauthentication" {print $2}')" = "no" ]; then
  ok "1a. sshd effective PasswordAuthentication is no"
else
  bad "1a. sshd effective PasswordAuthentication is not no (see sshd -T)"
fi
if [ "$(sudo sshd -T 2>/dev/null | awk '$1 == "permitrootlogin" {print $2}')" = "prohibit-password" ]; then
  ok "1b. sshd PermitRootLogin is prohibit-password"
else
  bad "1b. sshd PermitRootLogin is not prohibit-password"
fi
if [ "$(sudo passwd -S ubuntu | awk '{print $2}')" = "L" ]; then
  ok "1c. ubuntu account password is locked (key login still works)"
else
  bad "1c. ubuntu account password is not locked"
fi

if sudo ufw status 2>/dev/null | grep -q "^Status: active"; then
  ok "2a. ufw is active"
else
  bad "2a. ufw is not active"
fi
if sudo ufw status 2>/dev/null | grep ALLOW | grep -qv "22/tcp"; then
  bad "2b. ufw allows something other than 22/tcp"
else
  ok "2b. ufw allows only 22/tcp"
fi

if dpkg -s unattended-upgrades >/dev/null 2>&1 \
  && [ "$(systemctl is-enabled unattended-upgrades 2>/dev/null)" = "enabled" ]; then
  ok "3. unattended-upgrades installed and enabled"
else
  bad "3. unattended-upgrades is not installed and enabled"
fi

if grep -q '127.0.0.1:5432' docker-compose.yml \
  && grep -q '127.0.0.1:3000' docker-compose.yml; then
  ok "4a. compose binds the database and the app to 127.0.0.1 only"
else
  bad "4a. compose does not bind the database and the app to 127.0.0.1 only"
fi
if ss -tln 2>/dev/null | grep -q "127.0.0.1:5432" \
  && ss -tln 2>/dev/null | grep -q "127.0.0.1:3000"; then
  ok "4b. database and app are listening on 127.0.0.1"
else
  bad "4b. database or app is not listening on 127.0.0.1"
fi
if ss -tln 2>/dev/null | grep -E "0.0.0.0:(3000|5432)" >/dev/null; then
  bad "4c. database or app is listening on all interfaces"
else
  ok "4c. neither the database nor the app listens on all interfaces"
fi

APP_USER="$(sudo docker inspect --format '{{.Config.User}}' cmnh-app 2>/dev/null || true)"
DB_USER="$(sudo docker inspect --format '{{.Config.User}}' cmnh-db 2>/dev/null || true)"
if [ "$APP_USER" = "1000:1000" ]; then
  ok "5a. cmnh-app runs as user 1000:1000"
else
  bad "5a. cmnh-app user is '$APP_USER', expected 1000:1000"
fi
if [ "$DB_USER" = "999:999" ]; then
  ok "5b. cmnh-db runs as user 999:999"
else
  bad "5b. cmnh-db user is '$DB_USER', expected 999:999"
fi
if [ "$(sudo docker exec cmnh-app id -u 2>/dev/null || true)" = "1000" ]; then
  ok "5c. app process runs as uid 1000"
else
  bad "5c. app process does not run as uid 1000"
fi
if [ "$(sudo docker exec cmnh-db id -u 2>/dev/null || true)" = "999" ]; then
  ok "5d. database process runs as uid 999"
else
  bad "5d. database process does not run as uid 999"
fi
if sudo docker exec cmnh-app sh -c \
  'touch /data/report-pdfs/.harden-test && rm /data/report-pdfs/.harden-test' 2>/dev/null \
  && sudo docker exec cmnh-app sh -c \
  'touch /app/.next/cache/.harden-test && rm /app/.next/cache/.harden-test' 2>/dev/null \
  && sudo docker exec cmnh-app sh -c \
  'touch /app/baked/.harden-test && rm /app/baked/.harden-test' 2>/dev/null; then
  ok "5e. app (uid 1000) can write its three runtime paths"
else
  bad "5e. app (uid 1000) cannot write one of its runtime paths"
fi
if sudo docker exec cmnh-db sh -c 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null 2>&1; then
  ok "5f. database answers as the postgres user"
else
  bad "5f. database does not answer (pg_isready failed)"
fi

HTTP_UP=0
for _ in $(seq 1 18); do
  if curl -fsS -o /dev/null http://127.0.0.1:3000/ 2>/dev/null; then
    HTTP_UP=1
    break
  fi
  sleep 5
done
if [ "$HTTP_UP" = "1" ]; then
  ok "site answers HTTP 200 on localhost:3000"
else
  bad "site does not answer on localhost:3000 after 90 seconds (check docker compose logs app)"
fi

APP_IMAGE="${APP_IMAGE:-}"
if [ -n "$APP_IMAGE" ] && sudo docker run --rm --entrypoint sh "$APP_IMAGE" -c \
  'test ! -e /app/.env.local && test ! -e /app/.env.local.swp' 2>/dev/null; then
  ok "image contains no /app/.env.local (BUG-482 fix)"
else
  bad "image still contains /app/.env.local, or the image could not be checked"
fi

say ""
if [ "$FAILURES" -gt 0 ]; then
  printf 'HARDENING FAILED: %s check(s) failed. Fix them and re-run the script.\n' "$FAILURES" >&2
  exit 1
fi
say "HARDENING COMPLETE: all five measures verified on this server."
