# Deploy Thingery on a VPS

Target: any fresh Ubuntu 24.04 / Debian 12 VPS (2 GB RAM / 20 GB SSD is enough to start).
Result: `https://thingery.dev` serving the MCP endpoint, website, and discovery files,
with automatic HTTPS and encrypted nightly backups (§4).

Total time: ~15 minutes.

> **⚠️ Flagship VPS (thingery.dev): never run the plain form.** On the company
> VPS the production stack runs behind the platform web overlay, so every
> production-stack `docker compose` command MUST be:
>
> ```bash
> docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml …
> ```
>
> Plain `docker compose -f docker-compose.prod.yml up -d` recreates `caddy`
> with the self-hoster Caddyfile (no `web:3000` routes): every platform route
> falls through to the legacy `app` container and the website goes down
> (2026-11-26 outages THI-1536 and its same-day recurrence, identical
> signature, both triggered by a documented rotation step following this
> plain form). The overlay file and its runbook live in the private platform
> repo: `deploy/deploy-web.md` in `thingery/platform` (path reference only —
> do not copy platform material here). Self-hosters without the platform web
> layer: the plain form in the fresh-install section below is correct for you.

## 1. VPS initialization

```bash
ssh root@<VPS_IP>

# security basics
adduser --disabled-password thingery
usermod -aG sudo thingery
rsync --archive --chown=thingery:thingery ~/.ssh /home/thingery

# firewall: SSH + web only
apt update && apt install -y ufw
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp
ufw --force enable

# 2 GB swap as OOM insurance
fallocate -l 2G /swapfile && chmod 600 /swapfile
mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# Docker (official script)
curl -fsSL https://get.docker.com | sh
```

## 2. DNS (at your domain provider)

Point the domain at the server before starting Caddy (it needs to solve the ACME challenge):

| Type | Name | Value |
|---|---|---|
| A | `thingery.dev` | `<VPS_IP>` |
| AAAA | `thingery.dev` | `<VPS_IPV6>` (if the VPS has one) |
| CNAME | `www` | `thingery.dev` |

Using your own domain? Set `SITE_DOMAIN` and `PUBLIC_BASE_URL` in `.env`. The default is
`thingery.dev`, and Caddy serves the bare domain and redirects `www` to it.

## 3. First deploy

```bash
sudo su - thingery
sudo apt install -y git
git clone https://github.com/thingery/thingery.git /opt/thingery  # or: sudo mkdir /opt/thingery && sudo chown thingery /opt/thingery
cd /opt/thingery

cp .env.example .env
nano .env   # set POSTGRES_PASSWORD (required!), EMBED_API_KEY (optional), PUBLIC_BASE_URL=https://thingery.dev

export GIT_COMMIT=$(git rev-parse HEAD)
export BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose -f docker-compose.prod.yml up -d --build

# apply the schema (idempotent — safe to re-run)
docker compose -f docker-compose.prod.yml exec -T db psql -U thingery -d thingery < db/schema.sql
```

**Flagship VPS note:** the section above is the fresh self-host install. On
thingery.dev the stack runs behind the platform web overlay — on that machine
append `-f /opt/thingery-web/docker-compose.web.yml` to every command above
(see the warning at the top; runbook: `deploy/deploy-web.md` in the private
`thingery/platform` repo). The plain form here is only for installs without
the platform web layer.

Verify:

```bash
curl https://thingery.dev/healthz          # {"ok":true,...}
curl https://thingery.dev/llms.txt | head
```

### 3.1 Semantic search embeddings (optional)

Without `EMBED_API_KEY` the app runs keyword-only (contiguous substring
match). With a funded, OpenAI-compatible embeddings endpoint wired in,
search additionally uses cosine similarity over `vector(1536)` columns, so
multi-word and reworded queries match. Wiring (values only in `.env`, never
committed):

```bash
EMBED_API_URL=https://api.openai.com/v1/embeddings   # or a base URL; /embeddings is appended
EMBED_API_KEY=<key>
EMBED_MODEL=text-embedding-3-small
EMBED_DIMS=                                          # only when the model's default isn't 1536
```

- **Probe before wiring (THI-1743 lesson):** some OpenAI-compatible gateways
  serve no embeddings model at all even on a funded account, and some models
  default to dims other than 1536. Before activating, probe the endpoint and
  require a 1536-length vector back (run from the VPS, values stay in `.env`):

```bash
set -a; . /opt/thingery/.env; set +a
curl -s "$EMBED_API_URL" -H "Authorization: Bearer $EMBED_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"$EMBED_MODEL\",\"input\":\"probe\",\"dimensions\":1536}" \
  | jq '.data[0].embedding | length'   # must print 1536
```

  Models that accept a `dimensions` parameter (256–2048 on several providers)
  pair with `EMBED_DIMS=1536`; endpoints that ignore the parameter must be
  natively 1536-dim. Either way `src/embed.ts` drops wrong-dim vectors and
  falls back to keyword search — never a failed write.
- **Existing rows are not re-embedded on edit** — after activating keys, run
  the idempotent backfill (covers items, buyer_intents, wanted_items; skips
  rows that already have a vector; aborts loudly when `EMBED_API_KEY` is
  unset):

```bash
# inside the app container's project dir, with the overlay form on the
# flagship VPS (see warning at the top); plain form for self-hosters
docker compose -f docker-compose.prod.yml exec app sh -c "npm run backfill:embeddings -- --dry-run"
docker compose -f docker-compose.prod.yml exec app npm run backfill:embeddings
# verify
docker compose -f docker-compose.prod.yml exec -T db psql -U thingery -d thingery \
  -c "SELECT count(*) FILTER (WHERE embedding IS NOT NULL) AS with_emb, count(*) FROM items;"
```

Rollback: empty `EMBED_API_KEY` + `up -d` returns to keyword-only (vectors
stay in the db, unused).

## 4. Nightly backups (do not skip)

The Item Graph is the asset. Backups are **encrypted before they touch disk**
(client-side `age`) and pushed offsite to object storage; the decryption key
never lives on the VPS. Local retention: 14 days. Offsite retention: 30 days.

### Key management (one-time)

```bash
# on the OPERATOR's machine (never on the VPS):
age-keygen -o thingery-backup-key.age.txt
# prints: Public key: age1...  <- goes on the VPS in the backup script (not secret)
# the file itself is the PRIVATE key -> store it in a password manager,
# confirm it is saved, then delete the file.
```

The private key is the only way to restore. If it is lost, every backup is
unrecoverable. It lives in the operator's password manager — never on the VPS,
never in the repo, never in chat. The operator machine that holds the key (and
decrypts during drills) should be disk-encrypted.

**Recovery key (recommended).** Generate a second keypair on a *different*
operator account/machine, store it offline and separate from the primary
(second vault entry or printed in a physical safe), and encrypt every backup
to both recipients. The script supports this natively (THI-163): set
`RECOVERY_PUBKEY=age1...` in `/etc/thingery-backup.env` and every backup is
encrypted to both keys automatically — no script edit needed, and the log
prints `recovery recipient active` on each run. Cost is ~100
bytes per file; the win is that losing one secret no longer means losing all
backups. Rotate on event (suspected compromise, custody change) — age keys
have no calendar rotation requirement.

**Key rotation procedure.** Generate the new keypair on the operator machine →
encrypt to **both** keys (`-r OLD -r NEW`) for a transition window of ≥45 days
(local 14 d + offsite 30 d + margin) → verify a decrypt with NEW via the drill
→ drop OLD from the script → keep OLD in the manager until the last OLD-only
ciphertext has aged out of both retention windows, then destroy it.

### Backup script and cron (on the VPS)

```bash
sudo apt install -y age rclone                 # prerequisites
sudo nano /usr/local/bin/thingery-backup       # paste the script below
sudo chmod 0750 /usr/local/bin/thingery-backup
sudo tee /etc/logrotate.d/thingery-backup <<'LR'
/var/log/thingery-backup.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
}
LR
sudo crontab -e
# add (single entry; script does DB + images + prune + offsite push):
0 3 * * * /usr/local/bin/thingery-backup >> /var/log/thingery-backup.log 2>&1
```

Script contents (`/usr/local/bin/thingery-backup`):

```bash
#!/bin/bash
# thingery-backup - nightly encrypted backup pipeline (docs/deploy-vps.md section 4).
# DB dump and images tarball are encrypted with age BEFORE anything touches disk.
# The age PRIVATE key lives offsite (operator password manager), never on the VPS.
# Optional second recipient (recovery key): set RECOVERY_PUBKEY in
# /etc/thingery-backup.env and every backup is encrypted to both keys (THI-163).
set -uo pipefail
umask 077

PUBKEY='age1...YOUR-PUBLIC-KEY-HERE...'
# ^ your age PUBLIC key from "Key management" above (not secret — the private
# key never leaves the operator's password manager). The copy on the VPS
# (/usr/local/bin/thingery-backup) must match this line exactly; a monthly
# drill decrypt failure or a diff here = possible key substitution, treat as a
# security incident.
BACKUP_DIR=/var/backups
DATE=$(date +%F)
FAIL=0

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

# 0. Optional config: /etc/thingery-backup.env (root:root 0600, VPS only) may set
#    RECOVERY_PUBKEY (second age recipient, THI-163), RCLONE_* (offsite push:
#    RCLONE_REMOTE, RCLONE_KEEP_DAYS, RCLONE_PRUNE=off for no-delete creds),
#    HEALTHCHECK_URL (dead-man's switch). Sourced BEFORE encryption so a recovery
#    recipient applies to today's files immediately.
if [ -r /etc/thingery-backup.env ]; then set -a; . /etc/thingery-backup.env; set +a; fi
RECIPIENTS=(-r "$PUBKEY")
if [ -n "${RECOVERY_PUBKEY:-}" ]; then
  RECIPIENTS+=(-r "$RECOVERY_PUBKEY")
  log "recovery recipient active (encrypting to both keys)"
fi

DB_FILE="$BACKUP_DIR/thingery-$DATE.sql.gz.age"
IMG_FILE="$BACKUP_DIR/thingery-images-$DATE.tar.gz.age"

# 1. Database: pg_dump | gzip | age -> atomic rename (no truncated .age left behind)
DB_CID=$(docker ps -qf name=thingery-db)
if [ -n "$DB_CID" ] && docker exec "$DB_CID" pg_dump -U thingery thingery \
     | gzip | age "${RECIPIENTS[@]}" > "$DB_FILE.part"; then
  if [ -s "$DB_FILE.part" ] && [ "$(stat -c %s "$DB_FILE.part")" -ge 1024 ]; then
    # size floor: a truncated-but-nonempty dump must not log OK (THI-120 nit)
    mv "$DB_FILE.part" "$DB_FILE"
    log "db OK $DB_FILE $(stat -c %s "$DB_FILE")B"
  else log "db FAIL empty output"; rm -f "$DB_FILE.part"; FAIL=1; fi
else
  log "db FAIL pg_dump|gzip|age pipe"; rm -f "$DB_FILE.part"; FAIL=1
fi

# 2. Images: tar runs INSIDE the app container, piped straight into age
#    (plaintext images never land on VPS disk; old flow copied them via img.tmp)
APP_CID=$(docker ps -qf name=app)
if [ -n "$APP_CID" ] && docker exec "$APP_CID" tar czf - -C /app/uploads . \
     | age "${RECIPIENTS[@]}" > "$IMG_FILE.part"; then
  if [ -s "$IMG_FILE.part" ]; then
    mv "$IMG_FILE.part" "$IMG_FILE"
    log "img OK $IMG_FILE $(stat -c %s "$IMG_FILE")B"
  else log "img FAIL empty output"; rm -f "$IMG_FILE.part"; FAIL=1; fi
else
  log "img FAIL tar|age pipe"; rm -f "$IMG_FILE.part"; FAIL=1
fi

# 3. Local retention: 14 days (encrypted files; old plaintext names are untouched here)
find "$BACKUP_DIR" -name 'thingery-*.age' -mtime +14 -delete
log "local prune (14d) done"

# 4. Offsite push - gated on /etc/thingery-backup.env (sourced in step 0).
#    Expected vars: RCLONE_REMOTE="name:path" (+ RCLONE_CONFIG_<NAME>_* creds),
#    optional RCLONE_KEEP_DAYS (default 30) and RCLONE_PRUNE=off when the creds
#    cannot delete (THI-120 F2 write-only keys; retention is provider-side).
#    No-op with a log line until configured.
if [ -n "${RCLONE_REMOTE:-}" ]; then
  if rclone copy "$DB_FILE" "$RCLONE_REMOTE" && rclone copy "$IMG_FILE" "$RCLONE_REMOTE"; then
    log "offsite push OK -> $RCLONE_REMOTE"
    if [ "${RCLONE_PRUNE:-on}" = "off" ]; then
      log "offsite prune SKIPPED (RCLONE_PRUNE=off; provider-side lifecycle owns retention)"
    elif rclone delete --min-age "${RCLONE_KEEP_DAYS:-30}d" --include 'thingery-*.age' "$RCLONE_REMOTE"; then
      log "offsite prune (${RCLONE_KEEP_DAYS:-30}d) done"
    else log "offsite prune FAIL"; FAIL=1; fi
  else
    log "offsite push FAIL"; FAIL=1
  fi
else
  log "offsite push SKIPPED (not configured; see section 4 Offsite push)"
fi

# 5. Dead-man's-switch ping (optional; HEALTHCHECK_URL in /etc/thingery-backup.env).
#    Bare URL = full success; /skip = local OK but offsite not configured; /fail = any FAIL.
#    Endpoint is a CEO/vendor decision (e.g. healthchecks.io-style); unset = no ping.
if [ -n "${HEALTHCHECK_URL:-}" ]; then
  if [ "$FAIL" -ne 0 ]; then SIG="/fail"
  elif [ -z "${RCLONE_REMOTE:-}" ]; then SIG="/skip"
  else SIG=""; fi
  curl -fsS -m 10 --retry 2 "${HEALTHCHECK_URL}${SIG}" >/dev/null 2>&1 \
    && log "healthcheck ping OK (${SIG:-success})" \
    || { log "healthcheck ping FAIL"; FAIL=1; }
fi

exit $FAIL
```

### Offsite push (object storage)

Credentials live only in `/etc/thingery-backup.env` on the VPS (root:root, 0600).
Never in the repo. Any S3-compatible destination works via rclone:

```bash
RCLONE_REMOTE="offsite:thingery-backups/"        # <remote-name>:<bucket/path>
RCLONE_KEEP_DAYS=30                              # offsite retention
RCLONE_PRUNE=off                                 # no-delete creds (THI-120 F2):
                                                  # skip client-side prune entirely
# remote defined inline via env vars (no rclone.conf needed):
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Other             # any S3-compatible object storage
RCLONE_CONFIG_OFFSITE_ENDPOINT=https://<s3-endpoint>
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=<access-key>
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=<secret-key>
```

Two pitfalls when filling this in (seen in practice, 2026-10-28): the
**endpoint must be the full real URL** from the bucket page (e.g.
`https://s3.eu-central-003.backblazeb2.com` — a leftover `<region>` placeholder
silently truncates to host `s3.` and every push fails DNS), and on B2 the
**access key is the numeric keyID** (`<accountId>_KP…`), not the key's display
name. The script exports everything via `set -a`, so plain `VAR=value` lines
are correct — no `export` prefix needed.

Until this file exists the script logs `offsite push SKIPPED` and still writes
the local encrypted backups every night.

Offsite hardening requirements (security review THI-120 F2): use a **dedicated
bucket and a dedicated S3 key scoped to that bucket only**; prefer **write-only
credentials (no delete)** with retention enforced by a provider-side lifecycle
rule instead of the script's `rclone delete` — then VPS compromise cannot
destroy offsite history. When the key cannot delete, set `RCLONE_PRUNE=off` in
the env file so the script never attempts (and never fails) a client-side
prune; retention belongs to the lifecycle rule. Backblaze B2 note: keys whose
capabilities omit `deleteFiles` but include `listFiles`+`readFiles`+`writeFiles`
satisfy the no-destruction goal and work with `rclone copy` (the backups are
age-encrypted; bucket read access exposes only ciphertext). If the provider
supports it, bucket versioning or object-lock adds another layer. If
client-side pruning stays, scope it to our files only: `rclone delete --min-age
"${RCLONE_KEEP_DAYS:-30}d" --include 'thingery-*.age' "$RCLONE_REMOTE"`.

Optionally set `HEALTHCHECK_URL` in the same env file (dead-man's-switch ping:
bare URL on full success, `/skip` when offsite is not configured, `/fail` on
any failure; endpoint is an operator choice, e.g. a healthchecks.io-style
service). Until then, a daily log check stands in for alerting.

> Status 2026-10-14: CEO decision — **local-only for now**; revisit offsite when
> the service has real users. Superseded 2026-10-27: go-ahead granted (THI-404)
> — offsite push enabled; destination and enable date are recorded on THI-404.

### Restore test (monthly, ~5 minutes)

Never restore over the live database. The procedure restores into an isolated
scratch container with **no published ports** — reachable only via `docker exec`,
so production cannot be touched. Decryption happens **on the operator's machine**
(private key from the password manager); plaintext SQL streams over SSH straight
into the scratch container and is never written to the VPS disk.

> **Pre-2026-10-15 backups contain plaintext API keys (THI-158).** The
> `sellers.api_key` column (plaintext keys) was dropped from the schema on
> 2026-10-15; the first nightly backup taken after the drop is
> `thingery-2026-10-15.sql.gz.age`. Any restore from an **older** backup puts
> plaintext keys back into the restored database — the scratch container from a
> drill of an old backup therefore holds every seller's key, and such a restored
> database must never be exposed or promoted to production. Drills should use
> post-drop backups whenever one exists; restoring an older backup is allowed
> only with that same care (delete the scratch container immediately after,
> exactly as step 7 requires). This warning retires with the 14-day retention
> window (last plaintext-keyed backup expires 2026-10-29).

1. On the VPS: pick the latest backup and record its sha256:

   ```bash
   sudo ls -lh --time-style=long-iso /var/backups/thingery-*.age | tail -4
   B=/var/backups/thingery-$(date +%F).sql.gz.age   # or the newest from the listing
   sudo sha256sum "$B"                              # record this in the ops log
   ```

2. Fetch the encrypted file to the operator machine and verify it decrypts
   (integrity check happens after decrypt — you cannot gzip -t an .age file):

   ```bash
   # on the VPS: sudo cp "$B" /tmp/ && sudo chown $USER /tmp/"$(basename "$B")"
   scp <vps>:/tmp/thingery-$(date +%F).sql.gz.age .
   # on the VPS: rm /tmp/thingery-*.age
   age -d -i thingery-backup-key.age.txt thingery-$(date +%F).sql.gz.age > dump.sql.gz
   gzip -t dump.sql.gz && echo GZIP_OK             # must print GZIP_OK
   sha256sum thingery-$(date +%F).sql.gz.age        # must match the VPS-side hash
   rm dump.sql.gz                                  # delete the plaintext copy after the drill
   ```
   (Or skip the local plaintext file entirely and stream end-to-end in step 5:
   `age -d -i <key> <file>.age | gunzip -c | ssh <vps> 'docker exec -i …'`.)

3. Start an isolated scratch Postgres (pgvector) container on the VPS — same image
   as prod, throwaway password, no `-p` port mappings:

   ```bash
   docker run -d --name thingery-restore-test \
     -e POSTGRES_USER=thingery \
     -e POSTGRES_PASSWORD=$(head -c 24 /dev/urandom | base64) \
     -e POSTGRES_DB=thingery \
     pgvector/pgvector:pg16
   for i in $(seq 1 30); do
     docker exec thingery-restore-test pg_isready -U thingery >/dev/null 2>&1 && break
     sleep 1
   done
   ```

4. Confirm the scratch target is empty (must print `0`):

   ```bash
   docker exec thingery-restore-test psql -U thingery -d thingery -tc \
     "SELECT count(*) FROM pg_tables WHERE schemaname='public';"
   ```

5. Restore and time it, streaming the decrypted dump from the operator machine.
   `ON_ERROR_STOP=1` makes any SQL error fail loudly instead of producing a
   silently-partial restore:

   ```bash
   time (gunzip -c dump.sql.gz | ssh <vps> 'docker exec -i thingery-restore-test \
     psql -U thingery -d thingery -v ON_ERROR_STOP=1 -q')
   ```

6. Verify the restored data. Row counts must match the snapshot taken in the
   nightly backup (on a quiet DB that equals live; on an active DB live keeps
drifting after the snapshot — count the dump's own rows and compare, using live
as the reference point); run a joined query
   and check the pgvector extension so you know the data is usable, not just present:

   ```bash
   docker exec thingery-restore-test psql -U thingery -d thingery -c \
     "SELECT (SELECT count(*) FROM sellers) AS sellers,
             (SELECT count(*) FROM items) AS items,
             (SELECT count(*) FROM categories) AS categories,
             (SELECT extversion FROM pg_extension WHERE extname='vector') AS pgvector;"
   docker exec thingery-restore-test psql -U thingery -d thingery -c \
     "SELECT i.title, s.display_name AS seller FROM items i JOIN sellers s ON s.id = i.seller_id LIMIT 5;"
   # live counts for comparison (read-only, does not touch data):
   docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d thingery -tc \
     "SELECT (SELECT count(*) FROM sellers), (SELECT count(*) FROM items), (SELECT count(*) FROM categories);"
   ```

7. Clean up the scratch container (never delete the backup file itself):

   ```bash
   docker rm -f -v thingery-restore-test
   ```

8. Confirm production is untouched:

   ```bash
   curl -sf https://thingery.dev/healthz   # {"ok":true,...}
   ```

Record in the ops log (issue tracker): backup filename, size, sha256, restore
duration, live vs restored row counts, and the date. If any step fails, treat the
nightly backup as broken until fixed and escalate. A decrypt failure during the
drill can also mean the VPS script's public key was substituted — diff the
`PUBKEY=` line against this doc and treat a mismatch as a security incident.

Checklist line: after every drill confirm **no non-`.age` thingery files exist**
in `/var/backups` (`sudo find /var/backups -maxdepth 1 -name 'thingery-*' ! -name '*.age'`).
Ad-hoc pre-deploy dumps must pipe straight into `age` too — never leave a
plaintext twin: `docker exec $(docker ps -qf name=thingery-db) pg_dump -U thingery thingery | gzip | age -r <pubkey> > /var/backups/thingery-predeploy-<tag>.sql.gz.age`.

Drill history: 2026-10-12 end-to-end against a plaintext nightly (3.3 KB, 0.24 s,
counts matched); 2026-10-14 first end-to-end drill of the encrypted pipeline
(7.7 KB `.age`, decrypt + restore 2.1 s, counts matched, pgvector OK, images
tarball decrypts and lists); 2026-10-27 first post-API-key-drop drill (THI-403):
`thingery-2026-10-27.sql.gz.age` (17 KB, sha256 `ddd0e173…902e`), decrypt +
restore 0.83 s with ON_ERROR_STOP clean, restored 37 sellers / 21 items /
14 categories — equal to the snapshot's own row counts verified inside the dump
(live had drifted since the 03:00 snapshot to 22/28/14: smoke-test seller
deletions + new items), pgvector 0.8.7 OK, images tarball decrypts and lists
(12 entries). Re-run monthly — a backup that has never been
restored is not a backup.

The images backup (`thingery-images-*.tar.gz.age`) can be spot-checked on the
operator machine with:

```bash
age -d -i thingery-backup-key.age.txt thingery-images-$(date +%F).tar.gz.age \
  | tar tzf - | head    # list entries without extracting
```

## 5. Updating

Deploys are automated via the `deploy.yml` workflow (on push to `main`, plus a manual
`workflow_dispatch` trigger for no-op/re-deploys) once you set the
repo variables `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_ENABLED=true`, and the
`DEPLOY_SSH_KEY` secret in the protected `production` environment (§5.0).
`DEPLOY_ENABLED` is the arm switch: while it is unset the job skips on every push, and
deploys fall back to the manual equivalent below. The workflow itself only opens the
SSH session — the deploy steps execute server-side via the forced-command wrapper
`/usr/local/bin/thingery-deploy.sh` (§5.0). It applies `db/schema.sql`
(idempotent) **before** rebuilding — expand-phase
migrations are additive, so the running containers ignore them while the new code may
require the new columns; applying first avoids a window where authenticated traffic hits
`column ... does not exist` errors. Authoring rules for schema changes and backfills
(idempotency, expand-contract, preserving `updated_at` in content-neutral backfills —
ADR 0009) live in `docs/db-migrations.md`. It also exports `GIT_COMMIT`/`BUILD_TIME` before
building, so `/healthz` reports the deployed commit.

Since THI-3066 the app image is built **off-box** whenever possible: before the SSH step,
the same workflow builds the `runtime` stage (the exact stage the THI-2333 CI gate builds)
and pushes it to `ghcr.io/thingery/thingery-app:sha-<commit>`, with `GIT_COMMIT`/`BUILD_TIME`
baked at CI time so `/healthz` build-info semantics are unchanged (THI-68) and the deploy
smoke's `EXPECT_COMMIT=github.sha` still matches. The wrapper then pulls that image only
when the local store cannot satisfy the resolved reference (the THI-751 pattern), and falls
back to the documented on-box build when the image is missing everywhere — a ghcr outage,
a missing registry login, or a compose file from before this change degrades deploy speed,
not availability. Two sharp edges worth knowing: compose v2 `pull` exits 0 **without
pulling** for a service that has no `image:` key (the pre-THI-3066 compose), so the wrapper
re-inspects the reference after the pull and treats a no-show as missing-everywhere; and
the package is registry-private by default, so an anonymous/self-hoster pull needs
`docker login ghcr.io` first (as the user running compose) — otherwise the fallback build
covers it. `APP_IMAGE_TAG` in the VPS `.env` pins an arbitrary existing tag (e.g. the
previous commit's `sha-…`) for an outage-style rollback without a git revert.

**Digest-pinned deploys (THI-3442, review finding 8 on THI-3440).** Tags are mutable:
anything with `packages: write` on the package can re-push `sha-<commit>` with different
content. So the build job reads back the registry digest of the image it just pushed and
the deploy job forwards it to the wrapper (step env → `envs` export on the SSH session;
the forced command parses one anchored `export APP_IMAGE_DIGEST='sha256:…'` line out of
`SSH_ORIGINAL_COMMAND` — every other byte of the session text is ignored). The wrapper
then pulls `ghcr.io/thingery/thingery-app@sha256:…` and retags it to the expected
`sha-<commit>` ref, so the compose file keeps its single `image:` line. A digest that was
captured in the trusted, reviewed build job pins the content even if the tag is re-pointed
later; an explicit `.env` `APP_IMAGE_TAG` pin still wins (operator rollback intent, with
the THI-3441 caveat above), and a missing digest or failed digest pull degrades to the
documented tag/on-box arms — availability unchanged. The `EXPECT_COMMIT` smoke remains
the fail-closed backstop on top (THI-68).

**Checksum-pinned deploy client (THI-3449, THI-3444 finding F3).** The deploy job no
longer consumes `appleboy/ssh-action`: its entrypoint downloaded the drone-ssh release
binary at runtime with no checksum verification (the action's SHA pin covered the
script, not the binary — a release-side compromise or TLS-layer failure would have
executed attacker code as the deploy session). Since THI-3449 the deploy step fetches
the same drone-ssh v1.8.2 binary directly from the official release URL, verifies it
against pinned sha256 literals (linux-amd64 and linux-arm64; any other runner arch
fails loudly rather than fetching unpinned), and then runs it with the same `INPUT_*`
env bindings the action used internally — so the SSH session text (the
`export APP_IMAGE_DIGEST='sha256:…'` line + script, §5.0 wrapper parse) is unchanged.
Secrets stay in step `env:` (THI-2220). Upgrade rule: bump the `version` variable and
both sha256 pins in the same PR — a deploy-pipeline change needs Security review
before merge. Historical note: THI-224 originally shipped `appleboy/ssh-action`
SHA-pinned to `823bd89e131d8d508129f9443cad5855e9ba96f0` (v1.2.4) alongside
`permissions: contents: read` and the non-canceling `deploy` concurrency group; the
action reference is gone, the other two controls remain.

**Strict-digest opt-in (THI-3448, THI-3444 finding F2).** The default degrade above keeps
availability first; its documented residual (LOW) is the corner case where a failed digest
pull coincides with a poisoned re-pushed `sha-<commit>` tag already cached on-box — the tag
arm then serves that cached image. Operators who prefer integrity over deploy availability
can set `DEPLOY_STRICT_DIGEST=1` in `/opt/thingery/.env`: when a session digest is present
but the digest pull fails, the wrapper exits non-zero **before** any `up -d` — the running
release stays up, the Actions run goes red, and the deploy waits for the registry to
recover (undo by clearing the variable and re-dispatching). Unset/other values keep the
availability-first fallback; a missing session digest is not affected either way.

**Pinned-rollback caveat (THI-3441, review finding 7 on THI-3440).** A pinned-tag deploy
reports the **pinned (older) commit** in `/healthz`, so the workflow's
`EXPECT_COMMIT=github.sha` deploy smoke fails by design — that red run is the intended
fail-closed signal for an intentional rollback, not a broken deploy. Verify manually
against the pinned commit instead (the commit is the tag suffix):

```bash
EXPECT_COMMIT=$(sed -n 's/^APP_IMAGE_TAG=sha-//p' /opt/thingery/.env | tail -n1) bash scripts/prod-smoke.sh
```

The pin also **persists** in `/opt/thingery/.env` across later deploys until removed: a
forgotten pin keeps every subsequent deploy on the old image, and the repeatedly failing
commit smoke is the tripwire that catches it. Clear `APP_IMAGE_TAG` (comment it out)
once the incident is over to resume tracking `sha-<commit>`.

One-time upgrade note (THI-1706): since the compose network went IPv6-enabled
(see the `networks:` block in `docker-compose.prod.yml`), the first
`docker compose up -d` after pulling this change recreates the network and
restarts every service on it — expect roughly a minute of downtime, same blast
radius as a normal deploy. This is what makes inbound IPv6 connections DNAT
directly to Caddy with the real client source IP preserved; on a v4-only
network every IPv6 visitor shares one rate-limit bucket behind the bridge
gateway address. Self-hosters upgrading see this restart exactly once; volumes
are untouched. Manual equivalent (run as the
`deploy` user — it owns `/opt/thingery` — e.g. `sudo -u deploy bash -c '…'` over the
operator SSH session):

```bash
cd /opt/thingery && git pull && \
  docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml exec -T db \\
    psql -U thingery -d thingery -v ON_ERROR_STOP=1 < db/schema.sql && \
  GIT_COMMIT=$(git rev-parse HEAD) BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ) \\
  docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d --build
```

**Structural immunity for bare compose commands (THI-2305).** `/opt/thingery/.env`
pins the compose file set:

```bash
COMPOSE_FILE=docker-compose.prod.yml:/opt/thingery-web/docker-compose.web.yml
COMPOSE_PATH_SEPARATOR=:
```

A **bare** `docker compose …` (no `-f`) run from `/opt/thingery` therefore always
resolves both files — its merged config is identical to the wrapper command above
(verify with `docker compose config`). This closes the accident class where a quick
plain `docker compose up -d` recreated an overlay-less caddy (THI-1536 / THI-1668 /
THI-2302). Two boundaries to know: an explicit `-f` still overrides the pin, so a
bare `docker compose -f docker-compose.prod.yml …` remains an overlay-less caddy
recreation — always use the full two-file form or the wrappers; and the pin is only
read by shells that can read the 0600 `.env` (root/`deploy` — the `debian` operator
account fails loudly with a permission error instead of drifting). Do **not** copy
or symlink the overlay into `/opt/thingery`: a stray `docker-compose.web.yml` there
produces non-canonical container labels; the canonical overlay path is
`/opt/thingery-web/docker-compose.web.yml` only.

Known failure mode on that first recreation (seen on Docker 29.10.1,
2026-11-26): recreating the network can drop the compose service-name DNS
aliases of some services (`db`, `web`, `caddy`, `goatcounter` lost theirs;
only `app` kept its) even though every container still shows `running`. The
app then cannot resolve the database and `/healthz` goes red.

- **Symptom:** right after the first `up -d`, app logs show
  `getaddrinfo ENOTFOUND db` and `/healthz` returns
  `{"ok":false,"db":"unreachable"}` while all containers are `running`.
- **Diagnose:** compare each container's DNS names on the compose network —
  a healthy service lists its compose service name (e.g.
  `["thingery-db-1","db","<container-id>"]`); a hit container is missing its
  short service-name alias:

  ```bash
  docker inspect thingery-db-1 \
    --format '{{json .NetworkSettings.Networks.thingery_default.DNSNames}}'
  ```

- **Do not** just `docker compose restart` the affected services — aliases
  are not re-registered on restart and the failure persists.
- **Recover:** recreate all services once (idempotent, ~1 min, volumes
  untouched, same blast radius as a normal deploy), then re-check `DNSNames`
  and `/healthz` over both IPv4 and IPv6:

  ```bash
  docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml \
    up -d --force-recreate
  curl -4fsS https://thingery.dev/healthz && curl -6fsS https://thingery.dev/healthz
  ```

Verify the deployed build info (must match `git rev-parse HEAD` in `/opt/thingery`):

```bash
curl -s https://thingery.dev/healthz   # {"ok":true,...,"version":"…","commit":"…","buildTime":"…"}
```
If `commit` reports `"unknown"`, the deploy skipped the build args — rebuild with the
exports above. The site footer shows the same version + short commit.

**A deploy is done only when the functional smoke passes (THI-909).** The `deploy.yml`
workflow runs [`scripts/prod-smoke.sh`](../scripts/prod-smoke.sh) automatically after the
SSH deploy step: it re-checks `/healthz` against the triggering commit, then exercises
the real MCP contract against the public endpoint — `initialize`, `tools/list` (floor
count, exact set pinned by the anti-drift tests), and `search_items` query discipline
(distinctive `q` must filter below the no-`q` browse; a nonsense `q` must return
exactly 0). All probes are read-only and anonymous; nothing is created, so
[ops-smoke-policy.md](ops-smoke-policy.md) does not apply. After a **manual** deploy,
run it yourself and treat a red result as an open incident, not a completed deploy:

```bash
bash scripts/prod-smoke.sh   # or: EXPECT_COMMIT=$(git -C /opt/thingery rev-parse HEAD) bash scripts/prod-smoke.sh
```

Post-deploy smoke tests that create seller accounts in production must follow
[ops-smoke-policy.md](ops-smoke-policy.md): disposable `ops+thiXXX+…@thingery.test`
accounts, deleted before the run ends.

### 5.0 Automated deploy credentials (one-time, THI-223; hardened per THI-224)

The trust path is GitHub Actions → SSH → `deploy@<VPS_IP>`, restricted to the documented
deploy steps by two server/repository-side controls:

- **Forced command (THI-224 F3):** the deploy key's `authorized_keys` line forces
  `/usr/local/bin/thingery-deploy.sh` — a root-owned server-side script containing
  exactly the documented deploy steps. GitHub controls *when* deploys run; the server
  controls *what* a deploy can do. The workflow's inline script is just an explanatory
  echo; a stolen key (or a maliciously edited workflow file) still can only trigger the
  documented deploy.
- **Environment-scoped secret (THI-224 F1):** `DEPLOY_SSH_KEY` lives only in the
  protected `production` GitHub environment whose deployment-branch policy allows
  `main` only, so a `workflow_dispatch` from an unreviewed feature ref cannot resolve
  the key (the job fails at environment resolution, server-side enforced).

Setup:

1. **VPS: dedicated deploy user.** The automated key must never land on the operator
   account — it has passwordless sudo, and an automated credential must not be
   passwordless root.

   ```bash
   ssh <vps>
   sudo adduser --disabled-password --gecos '' deploy   # no sudo, no other keys
   sudo usermod -aG docker deploy                       # just enough to run compose
   sudo chown -R deploy:deploy /opt/thingery            # app tree owner
   ```

2. **VPS: the deploy wrapper** (canonical deploy steps, root-owned so only the
   operator can change them) **and the build-serialization lock** (THI-3067 — the
   wrapper and the platform web build engine share one `flock` file so an
   overlapping build waits instead of thrashing the host; provision the lock in
   the same breath as the wrapper):

   ```bash
   sudo install -o root -g root -m 0755 thingery-deploy.sh /usr/local/bin/thingery-deploy.sh
   # Build-serialization lock (THI-3067): /run is root-owned tmpfs cleared at
   # boot, so systemd-tmpfiles must (re)create it with fixed ownership —
   # root:deploy 0664 — for the deploy user to flock(2) it. Idempotent.
   sudo tee /usr/lib/tmpfiles.d/thingery-build.conf >/dev/null <<'CONF'
# THI-3067: build-serialization lock shared by the on-box build engines
# (/usr/local/bin/thingery-deploy.sh and the platform web build engine
# /usr/local/bin/thingery-build-web.sh).
f /run/thingery-build.lock 0664 root deploy -
CONF
   sudo systemd-tmpfiles --create /usr/lib/tmpfiles.d/thingery-build.conf
   ls -l /run/thingery-build.lock   # expect: -rw-rw-r-- root deploy
   ```

   Contents — the same steps as the manual equivalent in §5, ending with a
   `thingery-deploy: done at $GIT_COMMIT` marker (the workflow log shows this output,
   proving the wrapper ran):

   ```bash
   #!/bin/bash
   set -euo pipefail
   cd /opt/thingery
   git pull --ff-only
   docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml exec -T db \
     psql -U thingery -d thingery -v ON_ERROR_STOP=1 < db/schema.sql
   export GIT_COMMIT=$(git rev-parse HEAD)
   export BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   # THI-3067: serialize the build behind the shared lock (same file the
   # platform web build engine uses) so an overlapping train waits instead of
   # two parallel builds thrashing a small host into swap — the THI-3049
   # probe-outage mode. The degrade guard keeps an unprovisioned host working
   # (lockless, with a loud warning) instead of failing every deploy.
   build_lock=/run/thingery-build.lock
   if [ ! -e "$build_lock" ]; then
     echo "thingery-deploy: WARNING $build_lock missing (tmpfiles.d not provisioned? §5.0 step 2); builds run WITHOUT serialization (THI-3067)" >&2
     build_lock=/dev/null
   fi
   # THI-3066: prefer the CI-built app image. The workflow above pushes
   # ghcr.io/thingery/thingery-app:sha-<commit> (runtime stage, GIT_COMMIT/
   # BUILD_TIME baked) before the SSH step; pull only when the local store
   # cannot satisfy the resolved reference (THI-751 pattern). The pull arm
   # re-inspects after `pull app`: compose v2 pull exits 0 WITHOUT pulling
   # for a service that has no image: key yet (compose predating this
   # change) — a no-show is treated as missing-everywhere. Missing-
   # everywhere falls back to the on-box build below, so a ghcr outage or a
   # missing registry login (the package is private) never turns a deploy
   # red. APP_IMAGE_TAG in /opt/thingery/.env pins an existing tag (e.g. the
   # previous commit's sha-…) for an outage-style rollback.
   # THI-3442: the build job also hands the deploy the registry digest of the
   # exact image it built (tags are mutable; digests are content-addressed),
   # forwarded on the SSH session the forced command exposes as
   # SSH_ORIGINAL_COMMAND. Parse it with an anchored regex — every other byte
   # of the session text is ignored. An explicit APP_IMAGE_TAG pin in .env
   # (operator rollback intent, THI-3441 caveat) wins over the automatic
   # digest; no digest on the session or a failed digest pull falls through
   # to the documented tag/on-box arms below, so availability is unchanged.
   # THI-3448 (THI-3444 finding F2): DEPLOY_STRICT_DIGEST=1 in
   # /opt/thingery/.env opts out of that fall-through — a session digest
   # whose pull fails aborts the deploy (exit before any `up -d`, running
   # release untouched) instead of risking the tag/on-box arms during a
   # registry incident. Default unset keeps the availability-first degrade.
   # The digest pull retags the verified content to the expected sha-<commit>
   # ref, so docker-compose.prod.yml keeps its single documented image line;
   # a re-pushed malicious tag cannot change what a deploy runs, and the
   # EXPECT_COMMIT smoke stays the fail-closed backstop on top (THI-68).
   app_tag=$(sed -n 's/^APP_IMAGE_TAG=//p' /opt/thingery/.env | tail -n 1)
   export APP_IMAGE_TAG="${app_tag:-sha-$GIT_COMMIT}"
   strict_digest=$(sed -n 's/^DEPLOY_STRICT_DIGEST=//p' /opt/thingery/.env | tail -n 1)
   app_image="ghcr.io/thingery/thingery-app:${APP_IMAGE_TAG}"
   compose="docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml"
   app_digest=$(printf '%s\n' "${SSH_ORIGINAL_COMMAND:-}" \
     | sed -n 's/^[[:space:]]*export[[:space:]]\+APP_IMAGE_DIGEST=.\(sha256:[0-9a-f]\{64\}\).[[:space:]]*$/\1/p' \
     | head -n 1)
   digest_pinned=0
   if [ -n "$app_digest" ] && [ -z "$app_tag" ]; then
     echo "thingery-deploy: pinning app image to $app_digest (THI-3442)"
     local_digest=$(docker image inspect "$app_image" --format '{{index .RepoDigests 0}}' 2>/dev/null || true)
     if [ "$local_digest" = "ghcr.io/thingery/thingery-app@$app_digest" ]; then
       echo "thingery-deploy: local $app_image already matches $app_digest, skipping pull (THI-3442)"
       digest_pinned=1
     elif docker pull "ghcr.io/thingery/thingery-app@$app_digest" \
       && docker tag "ghcr.io/thingery/thingery-app@$app_digest" "$app_image"; then
       echo "thingery-deploy: pulled by digest $app_digest, tagged $app_image (THI-3442)"
       digest_pinned=1
     else
       if [ "$strict_digest" = "1" ]; then
         echo "thingery-deploy: DEPLOY_STRICT_DIGEST=1 and digest pull failed for $app_digest - failing the deploy instead of falling through; running release untouched, clear the variable to restore the availability fallback (THI-3448)" >&2
         exit 1
       fi
       echo "thingery-deploy: digest pull failed; falling back to the tag/on-box arms (THI-3442)" >&2
     fi
   fi
   if [ "$digest_pinned" = 1 ]; then
     $compose up -d
   elif docker image inspect "$app_image" >/dev/null 2>&1; then
     echo "thingery-deploy: app image $app_image is local, skipping pull (THI-3066)"
     $compose up -d
   elif $compose pull app && docker image inspect "$app_image" >/dev/null 2>&1; then
     echo "thingery-deploy: app image $app_image pulled from ghcr (THI-3066)"
     $compose up -d
   else
     echo "thingery-deploy: $app_image missing everywhere, falling back to on-box build (THI-3066)"
     flock -w 900 "$build_lock" $compose up -d --build
   fi
   # THI-1671 tripwire: verify the deploy did not recreate caddy without the web
   # overlay; if it did, run the documented restore immediately, then fail the run.
   caddy_label=$(docker inspect thingery-caddy-1 \
     --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' 2>/dev/null || true)
   if printf '%s' "$caddy_label" | grep -qF '/opt/thingery-web/docker-compose.web.yml'; then
     echo "thingery-deploy: caddy overlay label OK (THI-1671)"
   else
     echo "thingery-deploy: TRIPWIRE - caddy config_files label lost the web overlay (label=${caddy_label:-<empty>}); running the documented restore (THI-1671)" >&2
     docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d caddy
     echo "thingery-deploy: caddy recreated with the web overlay - EXITING NON-ZERO so this deploy is visibly failed and the drift cause gets investigated (THI-1671)" >&2
     exit 1
   fi
   docker image prune -f
   # §6d count-based retention, once per repo: keep the 7 newest sha- pins
   # (web since THI-3065; app since THI-3439 — the pull path's rollback
   # targets), delete older ones. Safe even before the post-deploy smoke:
   # in-use images are exempt and the keep set always covers the running
   # release plus rollback depth. A repo with no sha- pins exits 0.
   /usr/local/bin/thingery-web-image-retention.sh 7 ghcr.io/thingery/platform-web
   /usr/local/bin/thingery-web-image-retention.sh 7 ghcr.io/thingery/thingery-app
   echo "thingery-deploy: done at $GIT_COMMIT"
   ```

   After the `up`, the **tripwire** (THI-1671) re-reads the `com.docker.compose.project.config_files`
   label the deploy just wrote; if the web overlay is missing it immediately re-runs the documented
   restore (`up -d caddy` **with** the overlay, per the §5 note above) and exits non-zero, so the
   Actions run fails visibly instead of silently depublishing the platform routes. The
   `thingery-web-drift-check` cron (every 5 minutes on the VPS root crontab since
   THI-2302; formerly nightly-only at 04:17 UTC) is the standing watchdog for the same
   signature between deploys, and since THI-2305 its first-occurrence alerts and
   recovery notices also POST to the ops alert webhook (runbook in the private
   platform repo) instead of landing in the log only.

   **Build serialization semantics (THI-3067).** `flock -w 900` waits up to **15 minutes** for a
   concurrent build (a manual engine run or another deploy's build) to finish, then proceeds with
   a warm(er) cache; if the lock is still held after that, `flock` exits non-zero and the deploy
   fails visibly — nothing half-built, no lock left held; retry with a `workflow_dispatch` (or
   re-push). Deploys that don't build (everything except the `up -d --build` step) are never
   serialized — container lifecycle never queues behind the lock, keeping the blast radius at
   build-step timing only. The same lock file is used by the platform repo's web build engine
   (`/usr/local/bin/thingery-build-web.sh`, docs/deploy-web.md "Build serialization" in the
   private repo), which also degrades to `/dev/null` with a warning if the file is missing.
   Rollback: revert the wrapper's lock lines (the `build_lock=` guard and the `flock -w 900`
   invocation) — the §5 restore path above is unchanged; the tmpfiles conf can stay (it only
   maintains an empty file). Verify serialization live: start a long build, fire a second deploy
   — its Actions log shows it waiting on the lock and proceeding (or failing red after 15 min)
   instead of two builds interleaving.

3. **Operator machine: dedicated keypair** (never a personal key). The private key
   goes straight into the `production` environment secret and the local copy is
   destroyed — the secret is the only place the private key needs to live (rotation =
   fresh keypair, never reuse):

   ```bash
   ssh-keygen -t ed25519 -f thingery_deploy -N '' -C 'thingery-deploy-github-actions'
   gh secret set DEPLOY_SSH_KEY --env production -R thingery/thingery < thingery_deploy \
     && rm thingery_deploy
   ```

   Create the protected environment first (one-time; repo admin):

   ```bash
   curl -X PUT -H "Authorization: Bearer $(gh auth token)" \
     https://api.github.com/repos/thingery/thingery/environments/production \
     -d '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
   curl -X POST -H "Authorization: Bearer $(gh auth token)" \
     https://api.github.com/repos/thingery/thingery/environments/production/deployment-branch-policies \
     -d '{"name":"main"}'
   ```

4. **VPS: install the public key with `restrict` + the forced command** — `restrict`
   disables PTY, agent/X11/port forwarding and user-rc; exec-channel only, which is
   exactly what the deploy session uses (the drone-ssh client, §5). Verified in prod:
   exec works and runs the wrapper; `ssh -tt` is refused (`PTY allocation request failed`).

   ```bash
   echo "restrict,command=\"/usr/local/bin/thingery-deploy.sh\" $(cat thingery_deploy.pub)" \
     | sudo tee /home/deploy/.ssh/authorized_keys
   sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
   sudo chmod 600 /home/deploy/.ssh/authorized_keys
   ```

   ⚠️ From this moment **any use of this key performs a deploy** — never use it for
   ad-hoc SSH; it exists only inside the GitHub environment secret.

5. **Repo variables** (set `DEPLOY_ENABLED` last — it arms the workflow):

   ```bash
   gh variable set DEPLOY_HOST -R thingery/thingery --body <VPS_IP>  # public via DNS anyway
   gh variable set DEPLOY_USER -R thingery/thingery --body deploy
   gh variable set DEPLOY_ENABLED -R thingery/thingery --body true
   ```

Design notes (Security review THI-224 — conditional approval, F1–F5 applied):

- **No `from=` restriction** (confirmed): GitHub-hosted runners egress from the large,
  changing Azure ranges published at `api.github.com/meta` (hundreds of CIDRs) —
  maintaining that list in `authorized_keys` is a liability, not a control.
- **Forced command required** (overriding the earlier inline-script trade-off): with
  zero required reviews on `main`, an inline workflow script would be unreviewed
  arbitrary-exec-as-`deploy`; the wrapper bounds even a stolen key to the documented
  steps.
- **Docker group is host-root equivalent** (any member can `docker run -v /`). That is
  inherent to compose-based deploys; the mitigations are the dedicated non-sudo user,
  the forced-command wrapper, the environment-scoped secret, and fast revocation.
- Also shipped with THI-224: `appleboy/ssh-action` SHA-pinned to
  `823bd89e131d8d508129f9443cad5855e9ba96f0` (v1.2.4), `permissions: contents: read`,
  and a `deploy` concurrency group that never cancels mid-run.

**Regression checks (run after setup, and after any authorized_keys/environment
change):**

- **F1 (secret unreachable from unreviewed refs):** with `DEPLOY_ENABLED=true`,
  `gh workflow run deploy.yml --ref <feature-branch>` → the job must fail at
  environment resolution (`production` is restricted to `main`) and no deploy steps
  may run (VPS `git -C /opt/thingery rev-parse HEAD` unchanged).
- **F3 (forced command active):** the deploy job log must show the *wrapper's* output
  (`thingery-deploy: done at <sha>`), never the client-sent script's — proving the
  server overrides whatever the workflow sends. (The private key never leaves the
  GitHub secret, so there is no manual `ssh … 'id'` variant of this check; the
  dispatch log is the evidence.)

**Rotating the deploy key.** Generate a new keypair (step 3), replace the
`authorized_keys` line (step 4), `gh secret set DEPLOY_SSH_KEY --env production`
again, confirm with a `workflow_dispatch` deploy from `main`. A rotation is
exactly this sequence; record the before/after key fingerprints in your own
off-repo ops records when you rotate.

**Revoking.** Delete the `restrict,command=… ssh-ed25519 … thingery-deploy-github-actions`
line from `/home/deploy/.ssh/authorized_keys` — the trust path dies immediately; running
services are unaffected, only future deploys stop. Optionally also
`gh variable delete DEPLOY_ENABLED` (workflow skips) and
`gh secret delete DEPLOY_SSH_KEY --env production` (removes the private key from
GitHub).

### Upgrade notes (breaking deploys)

- **Session hardening (THI-115):** the first deploy after this change ships a new
  cookie format (`sellerId.iat.mac` with a server-side 30-day expiry and a
  per-seller `session_epoch` in the MAC) — **all sessions are invalidated once**;
  every logged-in user simply logs in again. The app also now refuses to start
  when `NODE_ENV=production` and `SESSION_SECRET` is unset, so confirm `.env`
  sets `SESSION_SECRET` (it does if you followed §3) before upgrading. Rollback
  is `git revert` + users log in again — same one-time effect.

### 5.1 Image pipeline: post-deploy spot-check, backfill, purge (THI-156/THI-166, fixes THI-169)

Run this after any deploy that touches `src/images.ts`. Blast radius for image-pipeline
deploys is the app container only (no schema/compose changes); rollback = rebuild at the
previous commit.

1. **Both-path fresh upload (F3).** Upload a large legal image (~49 MP, ≤ 5 MB) with EXIF/GPS
   twice: via `/mcp` `add_item_image` (API key auth) and via `POST /api/items/:id/images`
   (session cookie, raw body). CI tests glibc; prod runs musl — never rely on one path.
   Fixture: `python3 -c` with PIL — 7000×7000 gradient, `Image.Exif()` with a marker string
   and a GPS IFD (rational values as floats), saved as JPEG + WebP.
2. **Assert the stored copies are clean.** Download the returned `/img/items/...` URLs and
   verify: dims ≤ 2000, same-family format, zero EXIF/GPS/XMP/ICC, marker string absent
   from raw bytes. PIL: `im.getexif()`, `im.get_ifd(0x8825)`, `im.info`.
3. **RSS watch (Security N2).** During each upload sample
   `docker stats --no-stream --format "{{.MemUsage}}" thingery-app-1` (~1 Hz) and read the
   kernel high-water mark after: `docker exec thingery-app-1 awk '/VmHWM/{print $2}' /proc/1/status`.
   Record baseline / peak / settle. Also note `docker inspect -f '{{.HostConfig.Memory}}'
   thingery-app-1` (no cap → semaphore + `sequentialRead` are the bounds on the 2 GB box).
   Measured in prod 2026-10-14 (THI-168, ~49 MP uploads): baseline VmRSS 109.5 MB, peaks
   VmHWM 172.3 MB (JPEG via `/mcp`) / 177.9 MB (WebP via HTTP path), settle ~130 MB, request
   times 0.48 s / 0.55 s. (An earlier "baseline" recorded here predated THI-168 and had not
   actually been measured in prod — treat this block as the measured reference.)
4. **Backfill existing uploads** (idempotent; skips already-clean files — including
   clean-dims JPEGs whose only dirt is a COM segment, detected at the byte level since THI-169).
   The runtime image has no `scripts/` or dev deps, so run a one-off musl container matching
   prod, with the uploads volume nested under a host-persisted backup dir (the script copies
   originals — fsync + size-verified — to a *sibling* of the uploads dir, outside the served
   tree, then swaps the sanitized file in with a same-directory atomic rename, so the
   volume/bind-mount filesystem boundary never sees a cross-device rename):

   ```bash
   sudo mkdir -p /var/backups/thi166
   docker run --rm \
     -v /var/backups/thi166:/work \
     -v thingery_uploads:/work/uploads \
     -e UPLOADS_DIR=/work/uploads \
     -v /opt/thingery:/src:ro \
     node:22-alpine sh -c "cp -r /src /app2 && cd /app2 && npm ci --no-audit --no-fund >/dev/null 2>&1 && npx tsx scripts/reencode-existing-uploads.ts"
   ```

   Report the printed counts (processed/skipped/failed). A backup dir `uploads-backup-<date>/`
   is created on the host at `/var/backups/thi166/` only when at least one file is re-encoded.
   The empty `uploads/` dir docker creates there is just the volume mountpoint — ignore it.
5. **Purge (F8b).** Backups are purged once they are ≥ 7 whole days old (GNU find ignores
   fractional days, so actual retention is 7–8 days; earlier revisions shipped `-mtime +7`,
   which deletes on day 8+ — corrected in THI-169). Root crontab:

   ```bash
   0 5 * * * find /var/backups/thi166 -maxdepth 1 -type d -name "uploads-backup-*" -mtime +6 -exec rm -rf {} +
   ```

   Scope is strictly `uploads-backup-*` under `/var/backups/thi166` — never touch the
   age-encrypted nightly archives (`thingery-*.age`, key off-box). **If the purge cron was
   already installed with `-mtime +7`, update the line above as an announced runbook change**
   (root crontab edit = prod change; DevOps executes, one line, `crontab -e` as root).

### 5.2 Chat limits (THI-180): hourly turn limiters + daily token budget

The `/chat` page is the only cost-bearing browser surface (each turn drives LLM calls).
Since THI-180 it is bounded twice — both live in `.env` and apply on **container restart**:

- **Hourly turn limiters** (per seller when logged in, per IP otherwise):
  `CHAT_TURNS_HOURLY_AUTHED` (default 60) and `CHAT_TURNS_HOURLY_ANON` (default 10).
  Hitting one returns a 429 with a friendly message and logs a `rate_limit` line
  (`route:"/api/chat"`, attributed `sellerId` or `ip`).
- **Process-wide daily LLM token budget**: `CHAT_DAILY_TOKEN_BUDGET` (default and
  current prod value **2,000,000** tokens/day, UTC-day rollover). When exhausted,
  `/api/chat` returns a 429 (`"Daily chat budget exhausted — please try again tomorrow."`);
  in-flight turns finish their current round first (bounded overshoot).

**Reading usage:** every LLM-backed turn logs two lines (stdout/container logs):
`chat_turn_usage` (THI-185 telemetry — per-call token pairs, tool stats, outcome,
duration) and `chat_usage` (THI-180 security event — `model`, `rounds`, `tokens_in`,
`tokens_out`, `daily_total`, `budget`, `usage_source` with seller/ip attribution).
`usage_source: "estimate_fallback"` means the provider omits/corrupts usage and the
numbers are conservative estimates. To watch the budget:

```bash
docker logs thingery-app 2>&1 | grep '"type":"chat_usage"' | tail -5
```

**Tuning:** pick the budget from `chat_usage` evidence (sum `tokens_in`+`tokens_out`
per day vs. provider billing). A restart is required for any change to apply, and
**the budget is in-memory — a restart resets `daily_total` to zero** (UTC-day rollover
otherwise). **Kill switch:** set `CHAT_DAILY_TOKEN_BUDGET=0` + restart to disable the
aggregate cap without a deploy (hourly limiters still apply). Rollback of the whole
feature = revert the PR; PR-A/B modules are inert without the routes wiring.

### 5.3 Stripe order flow: enabling payments (live mode) + rollback (THI-358)

The order flow (ADR 0003) ships with a **kill switch**: with `STRIPE_SECRET_KEY`
empty/unset the app answers `payments_not_configured`, listings stay buyable as
off-platform orders, and the Stripe webhook endpoint mounts as a 503 stub.
`docker-compose.prod.yml` passes the seven `STRIPE_*` vars through from the VPS
`.env` (merged 2026-10-27, PR #142); before that the container never saw them.
Mode (test vs live) is derived **only** from the key prefix (`sk_test_` / `sk_live_`)
and is logged at boot:

```bash
docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml logs app 2>&1 | grep '\[config\] Stripe'
# → "Stripe payments enabled (live mode)" | "Stripe payments not configured … (kill switch)"
```

**CI side-effect hazard (observed 2026-11-27).** Every merge to main auto-deploys
and recreates the app container, which re-reads `/opt/thingery/.env` — so any
`STRIPE_*` edit activates on the NEXT routine deploy, without a dedicated
announcement (test mode went live on thingery.dev this way on 2026-11-27
13:09Z after the test key was placed in `.env`). Consequences: (a) never place
`sk_live_…` in `.env` until the flip is authorized and re-announced — otherwise
an unrelated merge silently flips prod live; (b) before any deploy window,
verify the key prefixes (counts only, never values):
`sudo -n -u deploy grep -c '^STRIPE_SECRET_KEY=sk_live' /opt/thingery/.env`
— expected `0` outside an authorized flip.

**Gate (updated 2026-11-28, owner directive).** Live mode means real buyer
payments and real Connect payouts. Flip only when ALL of the following hold:
1. the go-ahead is recorded on THI-358 — a later owner directive supersedes
   earlier card acceptances;
2. the payments terms of service — the **intermediary model** (owner option B,
   2026-11-28), NOT the earlier seller-of-record draft — are approved and
   published;
3. the platform Stripe account can create connected accounts (identity
   verification complete): the account owner confirms in the dashboard, or a
   probe connected account is created and immediately deleted via the API
   from the VPS;
4. only the Stripe account owner activates the account for live mode (business
   profile, bank details, platform + Connect terms accepted in the Stripe
   dashboard).

**Flip (all on the VPS, secrets never leave the box or this file):**

1. Account owner (or operator acting on owner-provided values) appends to
   `/opt/thingery/.env` — `STRIPE_SECRET_KEY=sk_live_…`,
   `STRIPE_WEBHOOK_SECRET=whsec_…` (the signing secret of the **live-mode**
   platform webhook endpoint from step 2a below),
   `STRIPE_CONNECT_WEBHOOK_SECRET=whsec_…` (the signing secret of the
   **live-mode** 'Connected accounts'-scoped endpoint from step 2b below — a
   second endpoint with its own secret; THI-1611 A1) and
   `STRIPE_EVENT_DESTINATION_SECRET=whsec_…` (the signing secret of the
   **live-mode** Accounts v2 **event destination** from step 2c below —
   THI-1681). Leave every `_PREVIOUS` twin unset unless rotating.
   **Key format (THI-1681):** Accounts v2 API calls (recipient account
   creation, v2 account links, event-destination delivery verification)
   require the **new-format secret key — 107 characters**, `sk_live_…`/
   `sk_test_…` followed by a long suffix. Legacy 40-character keys are
   rejected by v2 endpoints with `401 invalid_v2_key`; if the dashboard only
   offers the old format, reveal/create a new key and use that.
2. In the Stripe dashboard (live mode) register TWO webhook endpoints, both
   pointing at `https://thingery.dev/api/webhooks/stripe`:
   - **2a — platform endpoint** ("Account"-scoped, the dashboard default),
     events: `checkout.session.completed`, `payment_intent.succeeded`,
     `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`,
     `transfer.created`, `transfer.updated`, `transfer.reversed`. Copy its
     signing secret into `STRIPE_WEBHOOK_SECRET`. These are all
     platform-account events — orders, refunds, disputes, transfers.
   - **2b — Connected accounts endpoint** (scope "Connected accounts"),
     events: `account.updated`, `payout.failed`. Copy its signing secret
     into `STRIPE_CONNECT_WEBHOOK_SECRET`. Stripe delivers connected-account
     events ONLY to a Connect-scoped endpoint — the platform endpoint never
     receives them, so seller-onboarding detection (`account.updated`) and
     stuck-seller-payout alerts (`payout.failed`) depend on this second
     endpoint existing (THI-1611 A1; payout.failed handling THI-1624 A6).
   - **2c — Accounts v2 event destination** (THI-1681): v2 capability
     notifications
     (`v2.core.account[configuration.recipient].capability_status_updated`)
     NEVER arrive on the v1 webhook endpoints above — Stripe delivers them
     only through an **event destination**. Create it in the dashboard
     (Workbench → Event destinations) or via
     `stripe v2 core event_destinations create` with `type: "webhook"`,
     URL `https://thingery.dev/api/webhooks/stripe-v2`, subscribed to the
     recipient capability event, then copy its **signing secret** (a
     separate `whsec_…` value) into `STRIPE_EVENT_DESTINATION_SECRET`.
     This is the payout-ready path for v2 recipient accounts: without it,
     a v2 seller who finishes onboarding never gets
     `sellers.stripe_onboarded_at` set. (Accounts v1 sellers keep flipping
     via 2b; both paths share one flip routine — an account is badged once.)
     **Secret-visibility gotcha (THI-1814, API `2026-09-30.endive`):** a
     create via `stripe v2 core event_destinations create` returns the
     signing secret and URL **redacted** unless the request explicitly
     passes
     `include: ["webhook_endpoint.signing_secret", "webhook_endpoint.url"]`.
     Without that parameter the secret is unretrievable later — the
     destination has to be deleted and re-created — so pass `include` and
     copy the `whsec_…` into `STRIPE_EVENT_DESTINATION_SECRET` in the same
     step. (Dashboard-created destinations always display the secret.)
   Event-list notes (A6, THI-1624):
   - `transfer.paid` is deliberately NOT in either list: verified against
     Stripe's own OpenAPI spec at the pinned API version
     (2026-09-30.endive), it is no longer a subscribable event type — the
     `enabled_events` enum for `POST /v1/webhook_endpoints` omits it. The
     old runbook list named it in error;
     `transfer.created`/`transfer.updated` carry the payout-landed signal.
     The handler keeps a defensive `transfer.paid` alias so a
     legacy-subscribed delivery is never dropped.
   - `transfer.reversed` is platform-scoped (the platform creates the
     transfer): it arrives on 2a and closes A3/A4's tracked reversal debt
     (`order_events.transfer_reversed`).
   - `payout.failed` (stuck seller payout → durable operator alert) is a
     **connected-account** event: it only ever arrives on 2b. An unhandled
     `payout.failed` is invisible money; keep it in the Connect list.
   The app verifies each v1 delivery against the configured secrets in a fixed
   order — `STRIPE_WEBHOOK_SECRET`, then `STRIPE_CONNECT_WEBHOOK_SECRET`,
   then the two `_PREVIOUS` rotation twins — timing-safe per attempt, `400`
   when all fail, and nothing is ever written on a bad signature. The two v1
   secret families are also **class-bound** (THI-1711, spec
   `docs/specs/webhook-secret-class-binding.md`): the platform family
   (`STRIPE_WEBHOOK_SECRET(+_PREVIOUS)`) verifies only platform-class
   deliveries (no top-level `account`), the Connect family
   (`STRIPE_CONNECT_WEBHOOK_SECRET(+_PREVIOUS)`) only connect-class
   deliveries (`account` set to `acct_…`). A signature that verifies but
   violates the class is a forgery: final `400`, nothing written, a distinct
   `class violation:` log line. Rotation twins inherit the binding, so each
   family rotates independently; never configure the two families with the
   same value — same-value misconfiguration turns connect-class deliveries
   into loud `400`s (desired fail-closed). The rehearsal step covering the
   binding is `stripe-live-rehearsal.md` in thingery/platform. The v2
   endpoint verifies the same way against
   `STRIPE_EVENT_DESTINATION_SECRET` (+ `_PREVIOUS`) using the SDK's v2
   `parseEventNotification`; unset destination secret ⇒ the v2 endpoint
   mounts as a fail-closed 503 stub.
3. Recreate the app container (env changes need recreation, not rebuild):
   `cd /opt/thingery && docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d`
4. Verify: boot log shows `(live mode)`; `curl -s https://thingery.dev/healthz`
   still `200`; a listing shows `payment_available: true` via the MCP order tools;
   the Stripe dashboard's webhook page shows signature-verified deliveries.

**Stripe API version pin (A6, THI-1624).** `src/stripe.ts` constructs the
Stripe client with an explicit `apiVersion` literal — `STRIPE_API_VERSION`
(`"2026-09-30.endive"`, typed against the installed SDK v23's
`Stripe.LatestApiVersion`), never the SDK's silent default. Upgrading the
`stripe` npm package is a **deliberate act**: the build (and a CI guard test
asserting pin == installed SDK version) fails until `STRIPE_API_VERSION` is
re-confirmed against the new SDK. On any such upgrade: bump the pin, re-check
the event list above against the new OpenAPI spec version, and re-run the
test-mode rehearsal before deploy.

**Seller onboarding.** Sellers complete Stripe Connect onboarding via the app's
payout-setup flow once the platform account is live-enabled; `account.updated`
deliveries on the **Connected accounts endpoint** (step 2b) flip
`sellers.stripe_onboarded_at` for v1 accounts, and recipient-capability
notifications on the **v2 event destination** (step 2c) flip it for Accounts v2
recipient accounts (THI-1681) when `stripe_balance.stripe_transfers` is active —
without the respective registration, a seller who finishes onboarding never
becomes payout-ready. Confirm one seller onboarding (flag flips in `sellers`)
before declaring live mode operational; the test-mode rehearsal step with its
evidence checklist is `stripe-live-rehearsal.md` in thingery/platform (THI-571).

**Payout verification (platform-covered fees, THI-2130; A1 settlement, THI-2479).** The platform covers
the Stripe processing fee (ADR 0003 amendment 2): the seller transfer is the
**full gross payout base** (`src/stripe.ts` `sellerNetTransfer`) in the charge's
**settlement currency** (ADR 0003 amendment 3, spec THI-2467 §7). The buyer's latest-charge
**balance transaction** is the settlement source of truth, checked against two
invariants before any money moves: the charge must present the order currency
for the order's full total (**presentment exactness**), and the balance
transaction must name that charge as its `source` (**structural settlement
binding**) — any mismatch fails closed, never transfers against a wrong base.
Expected €1 verification order: buyer pays €1.00, seller receives
**€1.00**; ~€0.27 (standard EEA fee) stays on the platform balance as the
absorbed fee — that is correct behavior under the model, not a bug. When
verifying a payout (read-only, e.g. Stripe CLI `payment_intents retrieve …
--expand latest_charge.balance_transaction`):

- **Same-currency settlement** (`bt.currency` = order currency): the transfer
  amount must equal the order's payout base (item + shipping), and `bt.amount`
  must equal the order's full charge total — the pre-A1 invariants, unchanged.
- **FX settlement** (`bt.currency` ≠ order currency; probe-confirmed live for
  GBP→EUR at current rates — THI-2473; other pairs rely on fail-closed retry +
  rule-7 alerting, never generalized): the transfer amount is the **derived
  settlement share** `round(payout base × bt.amount / charge total)` in
  `bt.currency`, persisted on the order (`payout_amount_cents`/`payout_currency`),
  with one structured `[payout] … FX settlement accepted …` log line per payout.

**Configuration surface (settlement payouts).** The settlement change adds no
configuration: no new env keys, no mode flags, and no TEST/LIVE branch — one
code path, identical in both Stripe modes. The only schema delta is two
nullable `orders` columns (`payout_amount_cents BIGINT`, `payout_currency
CHAR(3)`) recording what the seller transfer actually moved; the standard
idempotent schema step applies them on the next deploy (additive, no
backfill, no down-migration). They are written in the same UPDATE as
`transfer_id` at the two payout write sites (inline release, sweep retry);
rows predating the deploy and zero-base orders (no transfer exists) stay
NULL. Surfacing them in order payloads is a later, read-side change.

On refunded orders buyers are refunded in full and Stripe keeps the fee; the
platform's exposure per refunded order is bounded by that fee.

**Chargebacks on paid-out orders (THI-1611 A3).** A `charge.dispute.created` /
`charge.dispute.closed` event for an order that is already terminal (`paid_out`,
`refunded`, `cancelled`, `completed`) cannot change state (#22 sources from
non-terminal states only) and is handled instead of dropped: every such event
writes a durable `terminal_dispute` row to `order_events` and alerts the
operator (alert kind `post_payout_chargeback`; `console.error` floor always,
`operator.post_payout_chargeback.v1` email when `OPERATOR_ALERT_EMAIL` is set).
On a paid-out order the recovery policy auto-attempts a full
`transfers.createReversal` of the seller's transfer — Stripe lands it as a
negative connected-account balance recovered from the seller's future earnings.
Skipped when the representment was WON (the charge stood — the payout is
legitimate), when the buyer was already refunded (`refund_id` set — a reversal
on top would double-recover), or when there is no transfer. The attempt outcome
is recorded on the order (`transfer_reversal` `order_events` row: `succeeded`,
`already_reversed`, `failed`). A FAILED reversal escalates with its own alert
(kind `reversal_failed`) — real money, not a log line: act via the Stripe
dashboard (reverse the transfer manually / reconcile) and keep the seller's
future payouts offset until the negative balance clears. If a dispute is later
WON after a reversal pulled the payout back, compensate the seller with a
manual Stripe-dashboard transfer — there is no re-release transition from
`paid_out` by design.

**Failed transfer reversals — tracked debt (THI-1611 A4).** The §6.6
refund-after-transfer path and the sweep retry (rule 11) share one core
(`src/reversal.ts`) and one durable record: the `orders.reversal` JSONB
column plus deduped `transfer_reversal` `order_events` rows. The A3
post-payout recovery records its own deduped `transfer_reversal` audit row
and shares the same §6.6 idempotency key and `reversal_failed` alert ref —
adopting the shared core there is the next step. A FAILED reversal never
blocks the buyer refund (buyer-first: the platform carries the gap as
tracked debt, not a lost log line). Operator-visible signal
(`OPERATOR_ALERT_EMAIL` set):

- `operator.reversal_failed.v1` — first failure per order (at-most-once
  dedupe, shared across paths). Real money is still with the seller; the
  sweep (rule 11) retries automatically — 5 attempts, backoff
  min(15min·2ⁿ, 6h). No action needed until escalation.
- `operator.reversal_escalated.v1` — retries exhausted (terminal for
  automation). **Action: reverse the transfer manually via the Stripe
  dashboard; the seller's future earnings carry the negative balance.** The
  order row stays `reversal = failed` until the debt is closed.

Tracked-debt listing query (any failed reversal not yet closed):

```sql
SELECT id, created_at, reversal->>'attempts' AS attempts,
       reversal->>'last_error' AS last_error
FROM orders WHERE reversal->>'status' = 'failed'
ORDER BY created_at;
```

The retry arm reconciles before every attempt (a reversal whose response was
lost shows up via `transfers.retrieve` as already `amount_reversed` — marked
reversed without a second money movement) and reuses the §6.6 idempotency
key `reversal:{order_id}`, so manual dashboard actions and automatic retries
never double-reverse.

**Rollback (documented path back to the kill switch).** Comment out or remove the
`STRIPE_*` lines in `/opt/thingery/.env`, then
`cd /opt/thingery && docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d`. The app
returns to `payments_not_configured` (new orders are off-platform), the webhook
endpoint returns to its 503 stub, and live-mode events stop verifying. Orders,
payment intents, and payouts already created in Stripe **remain real** — a
rollback stops new payments; it does not erase history or pending Connect
payouts. Rolling forward again = restore the same lines (or rotate secrets and
keep the old values in `STRIPE_WEBHOOK_SECRET_PREVIOUS` /
`STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS` for zero-downtime verification — set
the `_PREVIOUS` twin before swapping the current value, so deliveries signed
with the old secret keep verifying during the switch).

**Known gap.** No carrier keys are configured on this deployment, so
`in_transit` orders cannot advance via carrier webhooks. Orders reach `delivered`
via buyer `confirm_receipt` (state machine T6/T13) and payouts release via buyer
`release_funds` (T17) or the dispute-window sweep (T16). Enabling a carrier:
set `SHIPPING_PROVIDER` to exactly one of `easypost` / `shippo` plus that
provider's `*_API_KEY` and `*_WEBHOOK_SECRET` (`*_WEBHOOK_SECRET_PREVIOUS`
enables zero-downtime rotation), then restart. Keep Shippo in test mode
(`shippo_test_` token) until a real production label and one production
address-validate call have confirmed the wire field names; address verification
stays advisory and failure-open the whole time (unconfigured provider →
`not_checked`, no behavior change).

### 5.4 Item report review triage: enabling the board notification (THI-788 step 3)

The report button (THI-788 step 2) writes item reports to the `reports` table.
After each report INSERT commits, `src/report-review-notify.ts` POSTs one review
task to the operator-configured triage endpoint and stores the returned task id
in `reports.board_issue_ref`. Best-effort by design: one attempt, no in-process
retry — a failure leaves the ref NULL and never fails the user's report.
Delivery runs **off the report request path** (THI-1066): the notify is
scheduled after COMMIT and the user's request returns immediately, so a slow
triage endpoint cannot stall report filing — control-plane load spikes
(measured ~30s under load) only risk the notify itself, not the report. The
per-attempt budget is `REPORT_REVIEW_TIMEOUT_MS` (default 5000 ms, clamped to
[100, 600000]; empty/invalid falls back to the default). Because the budget no
longer taxes report latency, raise it to absorb spikes — e.g.
`REPORT_REVIEW_TIMEOUT_MS=60000` rides out the observed 30s class. A timed-out
or failed attempt leaves the ref NULL (recovery is the manual backfill below).
The seam is **disabled unless BOTH** `REPORT_REVIEW_CREATE_URL`
**and** `REPORT_REVIEW_API_TOKEN` are set; a deployment without them still
records reports, just without triage tasks.

Endpoint contract: `POST <REPORT_REVIEW_CREATE_URL>` with
`Authorization: Bearer <REPORT_REVIEW_API_TOKEN>` and body
`{ title, description, assigneeAgentId?, idempotencyKey }` (`idempotencyKey` =
`report-review:<report id>`, replay-safe). A 2xx response whose JSON body
carries a string `id` populates the ref. Redirects are a hard failure (the
bearer token must never ride a 3xx) — configure the final URL directly. If the
description carries an item link, set
`REPORT_REVIEW_ITEM_URL_TEMPLATE=https://<your-domain>/item/{id}` (literal
`{id}` placeholder). `REPORT_REVIEW_ASSIGNEE_ID` is passed through as
`assigneeAgentId` when set (triage ownership is operator policy).

**Reachability prerequisite.** The app container egresses through the host, so
whatever network the endpoint lives on, the **VPS host** must reach it over
HTTPS. If the endpoint is on a private overlay network (e.g. a WireGuard/
Tailscale tailnet), join the overlay from the VPS, and prefer deterministic
name resolution over changing host DNS: run the join with `--accept-dns=false`
and pin the endpoint host in `/etc/hosts` to its overlay IP (idempotent one
line). Containers do **not** inherit the host `/etc/hosts`, so also pin it for
the app container via `REPORT_REVIEW_HOST_PIN=<endpoint-host>:<overlay-ip>` in
the `.env` (compose `extra_hosts`; unset = no-op loopback pin). Verify from
inside the app container — node resolves `/etc/hosts` via getaddrinfo:

```bash
node -e "require('dns').lookup('<endpoint-host>',(e,a)=>console.log(e||a))"
```

**Wiring (values only in the VPS `.env`, never in the repo):**

```bash
cd /opt/thingery
printf '%s\n' 'REPORT_REVIEW_CREATE_URL=<endpoint URL>' \
  'REPORT_REVIEW_API_TOKEN=<token>' \
  'REPORT_REVIEW_ASSIGNEE_ID=<assignee id>' \
  'REPORT_REVIEW_ITEM_URL_TEMPLATE=https://thingery.dev/item/{id}' \
  'REPORT_REVIEW_TIMEOUT_MS=60000' >> .env
# env changes need a container recreate, not a rebuild:
docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d
```

**Verification (smoke per ops-smoke-policy.md — disposable account, deleted
after the evidence is captured):** file one report on a test item → expect a
review task created at the endpoint and `reports.board_issue_ref` non-NULL for
that row (`docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d
thingery -c "SELECT id, board_issue_ref FROM reports ORDER BY created_at DESC
LIMIT 1;"`); a duplicate report answers 409 friendly. Notify failures are
logged by the app and silent to users (grep container logs for
`review notification failed`).

**Rollback / kill switch:** remove (or empty) either `REPORT_REVIEW_CREATE_URL`
or `REPORT_REVIEW_API_TOKEN` in `.env`, then recreate the container — the seam
returns to no-op; reports keep flowing and existing refs stay stored. Blast
radius of the whole feature: the app container only (one outbound HTTPS call
per new report; no schema, no ports, no Caddy/db changes).

**Backfill sweep for missed notifies (THI-1068, spec §backfill of
docs/specs/item-reports.md):** a 5-minute sweep retries open reports whose
notify missed (`board_issue_ref` NULL — timeout abort, endpoint 5xx, process
exit). Bounded: up to 8 attempts with exponential backoff (1 min doubling,
cap 6 h); exhausted rows land in a visible dead-letter state instead of
retrying forever. Reports older than `REPORT_REVIEW_MAX_AGE_HOURS` (default
48, clamped to [1, 168] — the tracker retains idempotency keys 7 days, so the
window stays inside it) are skipped terminally (`skipped:stale`) rather than
triaged days late. Every retry POST rides the unchanged idempotency key
`report-review:<report id>`, so the tracker's dedupe absorbs replays and a
replay returns the existing task id. A 409 answer is terminal-success
(`conflict:409`): the task exists but the answer carries no recoverable id.

Dead-letter / skip inspection (the operational visibility surface):

```bash
docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d thingery -c \
  "SELECT review_notify_status, count(*), max(review_notify_last_error) AS last_error
     FROM reports WHERE board_issue_ref IS NULL GROUP BY 1;"
```

Manual recovery of a dead-lettered row (after fixing the endpoint — the
idempotency key makes the replay safe):

```bash
docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d thingery -c \
  "UPDATE reports SET review_notify_status='pending', review_notify_attempts=0,
     review_notify_next_attempt_at=now() WHERE id='<report uuid>';"
```

The sweep claims nothing while the triage seam is disabled (URL/token unset),
so the kill switch above also silences the backfill.

### 5.5 Notifications Phase 2: bounce webhook + operator alert mailbox (THI-1048)

Two dark-by-default knobs complete the notification stack. Both are passthrough
env in `docker-compose.prod.yml`; **values live only in the VPS `.env`**.

**1. `RESEND_WEBHOOK_SECRET` — bounce tracking.** While unset,
`https://thingery.dev/api/webhooks/resend` answers fail-closed 503 and hard
bounces are untracked (a dead address keeps being retried per notification,
then dead-letters). When set, the endpoint verifies Resend's HMAC signature
(`t=…,v1=…` over raw bytes, 5-min replay window) and on `email.bounced` or
`email.complained` (THI-1486) suppresses the address (`sellers.email_bounced_at`
— the general email-suppression timestamp, honored by the delivery sweep and
verification re-arm; the per-row marker records which event fired) and skips
its pending outbox rows — idempotent on redelivery (`src/webhooks-resend.ts`).

**Wiring:** generate the secret server-side, put the SAME value in the app
`.env` and in the Resend dashboard's webhook endpoint
(`https://thingery.dev/api/webhooks/resend`, events `email.bounced`,
`email.complained`):

```bash
cd /opt/thingery
grep -q '^RESEND_WEBHOOK_SECRET=' .env || \
  printf 'RESEND_WEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env
# then register the webhook in the Resend dashboard with the same value
# (view it on the VPS: grep '^RESEND_WEBHOOK_SECRET=' .env), and:
docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d app   # env changes recreate
```

**Verification:** `curl -i -X POST https://thingery.dev/api/webhooks/resend \
-H 'content-type: application/json' -d '{}'` → **400** `signature verification
failed` (a 503 means the secret is still unset). Real bounces/complaints log
`[webhooks:resend] bounce|complaint suppressed: …` in the app container.

**Rotating `RESEND_WEBHOOK_SECRET` (sub-runbook, THI-1420 — first executed
2026-11-26).** Every future rotation of the webhook signing secret follows
this runbook. Secret values live only in on-box shell variables — never
echoed into chat, issues, logs, or docs; the runbook references variables,
not literals.

**Dashboard action only if the endpoint is registered.** Registering the
endpoint in the Resend dashboard (URL + `email.bounced`/`email.complained`
events + the signing secret — wiring above) is optional functional wiring
(THI-1048 Phase-2). While the endpoint is unregistered, a rotation is pure
on-box `.env` work — no dashboard action at all. If it **is** registered,
rotate the dashboard's signing secret in the same sitting (per Resend's
UI/docs there is no rotate button: delete + re-create the endpoint with the
same URL and events, which issues a fresh secret). A short window where
Resend signs new but the app still verifies old only costs retried webhook
deliveries — bounce suppression is idempotent, zero data risk.

**1. Backup first (THI-1363 / docs/security.md §5 — never a tree-local
`.env.bak`):** timestamped copies of every stack's `.env` (prod, plus staging
when it exists) into the dedicated backups directory outside the app tree
(dir deploy-owned 0700, files 0600, keep the last ~10):

```bash
sudo mkdir -p -m 700 /opt/thingery-env-backups
sudo chown deploy:deploy /opt/thingery-env-backups
ts=$(date -u +%Y%m%dT%H%M%SZ)
sudo install -o deploy -g deploy -m 600 /opt/thingery/.env \
  /opt/thingery-env-backups/env-pre-webhook-rotate-$ts
[ -f /opt/thingery-staging/.env ] && \
  sudo install -o deploy -g deploy -m 600 /opt/thingery-staging/.env \
  /opt/thingery-env-backups/env-staging-pre-webhook-rotate-$ts
```

**2. Fresh value per stack:** `openssl rand -hex 32` (separate values for
prod and staging), piped via **stdin** into an atomic line replacer so the
value never appears in argv, stdout, or any transcript:

```bash
new=$(openssl rand -hex 32)            # lives only in this shell var
printf '%s\n' "$new" | sudo sh -c '
  IFS= read -r v                       # value arrives via stdin, never argv
  cd /opt/thingery
  tmp=$(mktemp .env.XXXXXX)            # same dir: the rename is atomic
  v="$v" awk "/^RESEND_WEBHOOK_SECRET=/ { print \"RESEND_WEBHOOK_SECRET=\" ENVIRON[\"v\"]; next }
              { print }" .env > "$tmp" &&
  chown --reference=.env "$tmp" && chmod --reference=.env "$tmp" && mv "$tmp" .env ||
  { rm -f "$tmp"; exit 1; }'
unset new
```

The `RESEND_WEBHOOK_SECRET=` line must already exist (initial wiring above);
the replacer swaps the value byte-exactly while preserving owner and mode,
and any failure (awk, chown, chmod, or mv) exits non-zero with the temp
removed and `.env` untouched — the step-4 NEW→200 probe remains the
decisive check.
For a **down** staging stack, replace its file value the same way — never
force the stack up just for a rotation.

**3. Recreate prod** (env change → recreate, not rebuild):

```bash
cd /opt/thingery && sudo docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml up -d
```

Over non-TTY SSH the client can time out while compose still finishes
server-side — verify the recreate by container start time, never by client
exit code:

```bash
sudo docker inspect $(docker ps -qf name=thingery-app) \
  --format '{{.State.StartedAt}}'
```

**4. Verify (zero-DB-write probe battery — `email.sent` is deliberately not a
bounce → 200 with no DB writes; behavior pinned by `tests/webhooks-resend.test.ts`).**
Run on the box, where both values live; print HTTP codes only:

```bash
body='{"type":"email.sent"}'; t=$(date +%s)
sig(){ printf '%s.%s' "$t" "$body" | openssl dgst -sha256 -hmac "$1" -binary | base64; }
OLD=$(sudo awk -F= '$1=="RESEND_WEBHOOK_SECRET"{print $2}' \
      /opt/thingery-env-backups/env-pre-webhook-rotate-<ts> | tr -d '\r')
NEW=$(sudo awk -F= '$1=="RESEND_WEBHOOK_SECRET"{print $2}' /opt/thingery/.env | tr -d '\r')

curl -s -o /dev/null -w 'unsigned -> %{http_code}\n' -X POST \
  https://thingery.dev/api/webhooks/resend \
  -H 'content-type: application/json' -d "$body"
curl -s -o /dev/null -w 'OLD     -> %{http_code}\n' -X POST \
  https://thingery.dev/api/webhooks/resend -H 'content-type: application/json' \
  -H "resend-signature: t=$t,v1=$(sig "$OLD")" -d "$body"
curl -s -o /dev/null -w 'NEW     -> %{http_code}\n' -X POST \
  https://thingery.dev/api/webhooks/resend -H 'content-type: application/json' \
  -H "resend-signature: t=$t,v1=$(sig "$NEW")" -d "$body"
curl -s -o /dev/null -w 'healthz -> %{http_code}\n' https://thingery.dev/healthz
```

Expected: unsigned → **400** (a 503 means the secret is unset — rollback);
OLD → **400** `signature verification failed` — the retired value no longer
authenticates anything, the actual point of the exercise; NEW → **200**
`{"ok":true,"ignored":"email.sent"}`; `/healthz` → **200**. Then confirm a
clean boot (no fail-closed mailer errors in `docker logs` since the recreate)
and abuse counts still zero — proof that no forged bounce slipped through
before or during the rotation:

```bash
docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d thingery -tAc \
  "SELECT count(*) FROM sellers WHERE email_bounced_at IS NOT NULL"
docker exec $(docker ps -qf name=thingery-db) psql -U thingery -d thingery -tAc \
  "SELECT count(*) FROM email_outbox WHERE last_error IN ('skipped:bounced','skipped:complained')"
```

**Rollback:** restore the old line from the timestamped backup via the same
atomic replace (read the old value into a shell var from the backup file),
then recreate the app. Blast radius: the app container (a full `up -d` pass
may also recreate caddy on a config-hash change); no schema, no ports, no db
changes.

**2. `OPERATOR_ALERT_EMAIL` — operator alert mailbox.** While unset,
dead-letter and sweep anomaly alerts (stuck money, stale disputes, dead
letters) only hit container logs. When set, `src/notify/operator.ts` plans
deduped `operator.*` outbox rows to that mailbox — delivered by the ordinary
delivery sweep (so they only send while email sending is enabled; at-most-once
per subject). The address is not validated by the app: point it at a mailbox
that exists, or its first bounce will suppress it like any other address.

**Wiring:** append `OPERATOR_ALERT_EMAIL=<mailbox>` to the VPS `.env`, recreate
the app container (same command as above).

**Verification:** presence-only — `docker compose -f docker-compose.prod.yml -f
/opt/thingery-web/docker-compose.web.yml exec app printenv OPERATOR_ALERT_EMAIL
>/dev/null && echo set`. First alert
lands as an `operator.*` row in `email_outbox` and sends with the sweep.

**Rollback:** unset either variable in `.env` + recreate — webhook returns to
the 503 stub (Resend retries, then disables the endpoint), alerts return to
log-only. Blast radius: the app container only (inbound webhook route already
proxied by Caddy; no schema, no ports, no db changes).

**3. `REPORT_ALERT_EMAIL` — item-report alias mailbox (THI-1451).** While
unset, item reports stay log-only (DB row + triage task, no email). When set,
each committed item report also plans one deduped account-less
`ops.item_reported.v1` outbox row (`dedupe_key report:{id}` — at-most-once
per report, ever) to that mailbox, delivered by the ordinary delivery sweep
past the verified-recipient gate (the alias is internal mail, not account
mail). Bodies are PII-minimal: report id, item URL, reason slug, timestamp —
never the motivation free-text. Same address guidance as
`OPERATOR_ALERT_EMAIL`: point it at a mailbox that exists (Thingery's own
deployment uses the `report@thingery.dev` alias). Review reports are not
mirrored — scope is item reports.

**Wiring:** append `REPORT_ALERT_EMAIL=<mailbox>` to the VPS `.env`, recreate
the app container (same command as above).

**Verification:** submit an item report, then check `email_outbox` for the
`ops.item_reported.v1` row (`dedupe_key = report:<id>`) and the sweep log for
its `sent` transition; the triage task still fires unchanged (independent
path).

**Rollback:** unset the variable in `.env` + recreate — reports return to
row + triage only, no email. Blast radius: the app container only (one
compose passthrough; no schema, no ports, no db changes).

### 5.6 Deploy blocked: "Not possible to fast-forward, aborting" (THI-1364)

The deploy wrapper runs `git pull --ff-only` (§5.0), so every deploy fails with
`fatal: Not possible to fast-forward, aborting.` when `/opt/thingery`'s local
history has diverged from `origin/main` — typically after a main history
rewrite. The code is fine; the checkout is just stranded, and the workflow
stays red until it is realigned.

**Recovery (verified working, THI-1362).** On the VPS, run as the **deploy
user** — the tree is deploy-owned, and `sudo -u deploy` also sidesteps git's
root `safe.directory` guard. First fetch and inspect:

```bash
sudo -u deploy bash -c 'cd /opt/thingery && git fetch origin && git status --porcelain'
```

Proceed **only if the tracked tree is clean**. Untracked files (`.env`,
`.env.bak-*`, other local-only material) are untouched by the reset; a
*tracked* modification must be explained before continuing. Then hard-align
the checkout and re-deploy via the workflow's manual trigger (operator
machine, needs `gh` + repo access):

```bash
sudo -u deploy bash -c 'cd /opt/thingery && git reset --hard origin/main'
gh workflow run deploy.yml --repo thingery/thingery
```

Verify as for any deploy: the workflow log shows the
`thingery-deploy: done at <sha>` marker (§5.0) with `<sha>` matching
`origin/main`, then `/healthz` reports the same commit. Rollback path is
inherent — the reset only moves to already-published main history and the
re-deploy is the standard wrapper steps (schema apply is idempotent; blast
radius: db + app + Caddy exactly as any deploy).

### 5.7 Seller payout automation: `SELLER_MANUAL_PAYOUTS` + `PAYOUT_*` env (THI-2294 §S4, SB-6)

Everything in this section is inert unless `SELLER_MANUAL_PAYOUTS=true`.
With the flag off, deployments keep byte-identical behavior: the sweep
timer self-gates and returns without touching Stripe or the database (O5).

**Environment variables** (read + boot-validated only when the flag is on;
defaults in parentheses; dimensional violations per RA6):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SELLER_MANUAL_PAYOUTS` | unset | Master flag: manual payouts mode (endpoints, sweep, §S1 chase). Off = legacy Stripe-managed payouts. |
| `PAYOUT_HOLDING_LIMIT_DAYS` | 90 | Stripe's holding period for the deployment's countries. Boot validation (F5) requires `AUTO < HOLDING − HOLD − BUFFER`. |
| `PAYOUT_AUTO_TRANSFER_DAYS` | 75 | Sweep trigger: balance dwell anchor age (§S1) ≥ this → whole-balance payout, ignoring `PAYOUT_MANUAL_MIN_EUR`. |
| `PAYOUT_LIMIT_WARN_DAYS` | 82 | Invariant arm (F6): balance stuck with no payout ≥ this → `holding_limit:{account}` operator alert, re-armed every 24h while the condition holds. |
| `PAYOUT_BANK_CHANGE_HOLD_HOURS` | 72 | Pause after a seller bank-detail change (F4); the deferred payout runs at hold expiry (N3 immediate pass). |
| `PAYOUT_REAUTH_WINDOW_MINUTES` | 15 | Step-up re-auth window after credential changes (SB-2). |
| `PAYOUT_MANUAL_MIN_EUR` | 0 | Minimum for SELLER-INITIATED transfers only — **never** gates the automatic holding-limit transfer (owner decision 2026-12-01). RA6-validated in its own unit. |
| `PAYOUT_SETTLE_BUFFER_DAYS` | 2 | Boot-validation buffer: room for money to settle between auto-transfer day and the hard limit. |
| `PAYOUT_ESCALATION_DAYS` | 7 | N3 ladder arm: `HOLDING − anchor age ≤ this` → `deadline_risk` alert (daily re-arm); T−72h → ops escalation + second seller email; T−24h → RA5 rule. |

**F5 fail-closed:** if any boot predicate fails (bad dimensionality, `AUTO`
not strictly below `HOLDING − HOLD − BUFFER`, country/period mismatch with
`SELLER_COUNTRY_ALLOWLIST`), the config logs the violations at boot and
`payout.sweepEnabled=false` keeps the whole sweep off. Never loosen a limit
to make the sweep run — fix the values.

**Sweep mechanics (SB-6):** daily in-process pass, oldest dwell anchor
first, 200 accounts per run; the remainder waits for the next run (a
persistent backlog alerts daily — `balance_sweep_backlog`). The sweep
sends the seller's whole available balance to their bank automatically;
failed payouts alert via the existing `payout.failed` handler and retry
on the next daily run. `payout.paid` notifies the seller that the bank
transfer completed (at-most-once per payout). Both webhook events arrive
on the Connect-scoped endpoint already configured in §5.3.

**RA5 operational contract (T−72h → T−24h):** when the ladder escalates
(`deadline_escalation`, <72h to the holding limit during an active bank
change), verify the pending bank change out-of-band with the seller. If
the verification fails, is contradicted, or the seller/support reports an
unauthorized change, set a fraud indicator on the connected account
BEFORE the deadline: `metadata.payout_fraud_hold = "1"` on the
connected account (Stripe dashboard or API). At T−24h the sweep then
**withholds** — the payout is held 7 more days past the Stripe period
(extended on every withholding run) with a `deadline_withhold` audit
alert; engage Stripe support about the bank change. Money stays on the
seller's balance and is recoverable. Clearing the flag (and letting the
hold lapse) resumes automatic payouts — recovery is automatic, never a
silent drop. With **no** fraud indicator at T−24h the sweep applies the
documented override: the payout is released despite the hold, paid to
the credential-auth verified bank on file, audited in `holding_override`
(actor, reason, ladder alert ids). Ops never judges inside the 24h
window — the flag set during the 72h verification is the only input. The
flag is enforced at the payout choke point on EVERY whole-balance path —
the daily sweep AND the seller's self-serve whole-balance endpoint (which
refuses with a deliberately neutral hold response) — so a flagged seller
cannot pay themselves out manually during the withholding window either.
The flag is not an account freeze: payouts initiated from the Stripe
dashboard bypass Thingery entirely — engage Stripe support to stop those.

**Runbook check:** `docker logs thingery-app 2>&1 | grep balance-sweep`
shows one `run complete` line per day with per-account classifications
(`paid`, `bank_change_hold`, `warned`, `no_bank`,
`requirements_past_due`, `nothing_to_transfer`, ladder tiers). Missing
daily lines for a flag-on deployment means the timer died with the
process — redeploy (the boot run self-heals).

### 5.7a Activating manual payouts on thingery.dev (THI-2294 §S10; SB-10 runbook)

Activation is **env-only** — no code change, no default flip (O5). The code
ships inert with the flag off everywhere; flipping the deployment env is the
whole activation. **Authority:** DevOps executes on agent authority (THI-705),
**inside the THI-358 live-payments gates** — never before the live gates pass.

1. Set the env in `/opt/thingery/.env` (values per the §5.7 table and the
   per-country holding-period table in THI-358's live checklist):

   ```
   SELLER_MANUAL_PAYOUTS=1
   PAYOUT_HOLDING_LIMIT_DAYS=<per country table>
   PAYOUT_AUTO_TRANSFER_DAYS=<per country table>
   PAYOUT_LIMIT_WARN_DAYS=<per country table>
   PAYOUT_SETTLE_BUFFER_DAYS=2
   PAYOUT_BANK_CHANGE_HOLD_HOURS=72
   PAYOUT_REAUTH_WINDOW_MINUTES=15
   PAYOUT_MANUAL_MIN_EUR=0
   PAYOUT_ESCALATION_DAYS=7
   ```

2. Redeploy via the standard workflow trigger (§5.0). Verify at boot:
   the F5 boot validation logged NO `payout` violations
   (`docker logs thingery-app 2>&1 | grep -i '\[config\]'` — any
   `Holding-limit sweep DISABLED` line means fix the values, never loosen a
   limit), `/healthz` reports the new commit, and the runtime-selected copy
   is live: `curl -s https://thingery.dev/llms.txt | grep -i balance` shows
   the balance variant (`get_seller_balance` bullet present). The payout
   emails, status text and chat guidance select themselves from the same
   flag — nothing else to switch.
3. Confirm the MCP registry flipped: `/mcp` now lists `get_seller_balance`
   and `get_payout_setup` describes the activation page (SB-7/SB-8 are
   flag-selected at registration).
4. Post the activation evidence (env keys set — never values that are
   secret, boot log lines, healthz commit, llms.txt grep) on THI-358.

### 5.7b Reverting manual payouts (rollback, §S10 honest limit)

First-line rollback — **env revert**: set `SELLER_MANUAL_PAYOUTS=0` (or
remove the `PAYOUT_*` values) in `/opt/thingery/.env` and redeploy (§5.0).
Flag-off paths are always present and tested; the runtime-selected copy
(emails, status text, chat guidance, `/llms.txt` → the express variant)
reverts with the flag automatically. The sweep self-gates off.

**Honest rollback limit (§S10, F2-corrected):** once real `none`
(manual-payouts) accounts exist, the env revert is NOT a policy-clean
rollback: a flag-off deployment mints Stripe-hosted onboarding links for
those accounts again (Stripe accepts them — spike evidence), which returns
the Stripe-hosted UX and stops the requirements chase, violating decision 1.
Hosted activation links also go policy-dead for `none` accounts on a
flag-off deployment. The **true rollback for a broken new path is a code
revert** (to the last commit before the seller-balance work, then the
standard redeploy; schema changes in the seller-balance series are additive
columns — the reverted app ignores them). In test mode this is moot: no
real accounts exist and accounts wipe before live. Stated plainly so nobody
mistakes the env var for a full escape hatch.

## 6. LLM guard: provider balance/failure detection

If the LLM provider account balance hits zero, chat fails SILENTLY without a
guard: every inference call returns a 429 "Insufficient balance" signature and
users only see a generic failure banner — an incident of exactly this shape
(balance exhausted for days before anyone noticed) is why this guard exists.
The LLM guard makes that signature loud. It runs on the VPS as root cron every
5 minutes (`scripts/llm-guard.sh` in the repo is the source of truth):

1. **Probe**: one 1-token chat completion against the **same** endpoint, model
   and key the app container uses (read from the running container's env — the
   key never lands on the VPS disk). Classified: `llm_balance_exhausted`
   (429/402 with the 1113/balance/recharge signature), `llm_auth_error`
   (401/403), `llm_provider_fail` (anything else incl. timeouts), `app_down`.
2. **Error streak**: `chat_turn_usage` lines with `outcome=error` in the app
   logs (≥ 5 in 15 min while the probe is healthy → `llm_error_streak` — catches
   tool-loop breakage a single probe call misses).
3. **First-occurrence alerting**: state in `/var/lib/thingery-llm-guard/` — one
   alert per class on first occurrence, at most one reminder per 24 h while the
   failure persists, one recovery line when health returns. Never per-request.
   The current state is always readable in `/var/lib/thingery-llm-guard/status`
   (that status file is what a periodic alerting routine should read; route
   balance-exhaustion alerts to whoever owns provider account recharging).
4. **Optional push**: if `ROUTINE_WEBHOOK_URL` is set in
   `/etc/thingery-llm-guard.env`, each alert/recovery is also POSTed there
   (routine webhook or any alert endpoint). No-op with a log line
   until configured — same posture as the offsite push in `thingery-backup`.

### Install (on the VPS, one-time)

```bash
# from a repo checkout that has scripts/llm-guard.sh (deployed to /opt/thingery):
install -o root -g root -m 750 /opt/thingery/scripts/llm-guard.sh /usr/local/bin/thingery-llm-guard
mkdir -p -m 700 /var/lib/thingery-llm-guard
# optional config (root:root 0600): webhook + thresholds — see header of the script
cat > /etc/thingery-llm-guard.env <<'EOF'
# ROUTINE_WEBHOOK_URL=
# ROUTINE_WEBHOOK_TOKEN=
EOF
chmod 600 /etc/thingery-llm-guard.env
sudo crontab -e   # add:
# */5 * * * * /usr/local/bin/thingery-llm-guard >> /var/log/thingery-llm-guard.log 2>&1
```

Cost note: a healthy probe consumes ~1 completion token of the configured
probe model every 5 minutes (≈ 288 tiny calls/day, negligible; rejected calls
cost nothing).

### Verify / drill (any time)

```bash
sudo /usr/local/bin/thingery-llm-guard              # manual run; log line shows class + action
sudo cat /var/lib/thingery-llm-guard/status        # current status (status=ok|alerting + class)
sudo tail -5 /var/log/thingery-llm-guard.log
sudo /usr/local/bin/thingery-llm-guard --test-signature   # drill the full alert path (writes status.test only)
```

`--test` / `--test-signature` never touch the production state file; the drill
alert is visible in the log and (if configured) the webhook, marked `test:true`.

**Rollback:** comment the crontab line (detection stops; nothing else depends on
it). The script reads but never modifies app/db/Caddy state.

## 6b. Daily metrics snapshot

`scripts/daily-metrics.sh` (source of truth; see `docs/metrics.md`) aggregates
the three funnel numbers — activation, search success, listing funnel — from
app-container analytics lines + read-only SQL, prints a 4-line summary, and
writes `metrics/daily-YYYY-MM-DD.json` (counts only, no PII). Snapshots are the
durable record because container logs rotate (§7).

Install once from the repo checkout at `/opt/thingery` (the script runs in
place; it needs no copy in `/usr/local/bin`). Dependency: `jq`
(`sudo apt-get install -y jq` — installed on the VPS 2026-10-27):

```bash
sudo tee /etc/cron.d/thingery-daily-metrics >/dev/null <<'CRON'
# daily metrics snapshot (00:10 UTC). Read-only; writes /opt/thingery/metrics/.
10 0 * * * deploy cd /opt/thingery && scripts/daily-metrics.sh >> /var/log/thingery-daily-metrics.log 2>&1
CRON
sudo chmod 644 /etc/cron.d/thingery-daily-metrics
sudo touch /var/log/thingery-daily-metrics.log && sudo chown deploy:deploy /var/log/thingery-daily-metrics.log
```

(`deploy` owns `/opt/thingery` and is in the `docker` group — same posture as
the deploy flow in §5.)

Since THI-1730 the app-log source is the host journal (§7), which is
`systemd-journal`-group-readable only — grant the cron user read access.
(Observed missing on the VPS 2026-11-26: the script silently returned zero
app-line metrics while running fine as `deploy` — verify this step or the
snapshot is counts-of-zero.)

```bash
sudo usermod -aG systemd-journal deploy   # applied on the VPS 2026-11-26
sudo -u deploy journalctl -t thingery-app --since -30m | tail -2   # verify: app lines appear
```

**Verify:** `scripts/daily-metrics.sh` from `/opt/thingery` (expect a summary
block + a file under `metrics/`), then `tail -1 /var/log/thingery-daily-metrics.log`
the next day. Read any snapshot with
`cat /opt/thingery/metrics/daily-*.json | jq .`

Every summary line includes a `synthetic:` strip (sellers / open items /
active items — organic-only exclusion per `scripts/synthetic-sellers.sql`,
docs/ops-smoke-policy.md "Audit"). Nonzero synthetic **items** mean an ops
fixture outlived its run and one may be publicly browsable: sweep identities
with `scripts/check-fixture-leaks.sh`, take the items down same-day
(moderation-runbook §2/§4), and file a scoped cleanup task — never silently
delete (policy rule 4).

**Rollback:** `sudo rm /etc/cron.d/thingery-daily-metrics` — collection stops;
existing snapshots stay. The script only reads containers/DB and writes under
`metrics/`; it never mutates app or Caddy state.

### 6b-2. Weekly MCP tool-call counter (KPI §11, THI-2043)

`scripts/weekly-tool-calls.sh` counts MCP tool calls served per ISO week
(Mon 00:00 UTC) from the THI-371 `tool_call` lines with a per-tool breakdown —
the Secretary digest's headline KPI. Ops-smoke/E2E fixture calls (sellers
matching `scripts/synthetic-sellers.sql`) are excluded from the organic
headline and separately tagged (`fixture_calls`, `by_tool_fixture`); see
[metrics.md](metrics.md) "Weekly MCP tool-call counter". It writes a rolling
snapshot `metrics/week-<ISOweek>.json` (overwritten in place per week,
idempotent) and prints a digest-ready summary.

Install once from `/opt/thingery` (same posture as §6b — the daily 00:20 UTC
run refreshes the rolling current-week snapshot so the latest file is always
the week so far):

```bash
sudo tee /etc/cron.d/thingery-weekly-tool-calls >/dev/null <<'CRON'
# weekly MCP tool-call counter (KPI §11, THI-2043): rolling current-ISO-week
# snapshot, refreshed daily. Read-only; writes /opt/thingery/metrics/week-*.json.
20 0 * * * deploy cd /opt/thingery && scripts/weekly-tool-calls.sh >> /var/log/thingery-weekly-tool-calls.log 2>&1
CRON
sudo chmod 644 /etc/cron.d/thingery-weekly-tool-calls
sudo touch /var/log/thingery-weekly-tool-calls.log && sudo chown deploy:deploy /var/log/thingery-weekly-tool-calls.log
```

**Verify:** `scripts/weekly-tool-calls.sh` from `/opt/thingery` (expect a
summary block + `metrics/week-*.json`), and for a previous full week
`scripts/weekly-tool-calls.sh --last`. Reads: `cat /opt/thingery/metrics/week-*.json | jq .`

**Rollback:** `sudo rm /etc/cron.d/thingery-weekly-tool-calls` — collection
stops; existing snapshots stay. Read-only like §6b: journal + DB reads, writes
under `metrics/` only; no app/db/caddy service is touched.

## 6c. Daily docker builder prune

Every image build (deploys rebuild the app image — §5) leaves daemon-global
build cache behind, and it grows without bound: on a small VPS it can quietly
eat gigabytes between `df -h` checks (§8). Bound it with a daily prune of
**build cache only** (at several deploys a day the cache refills within a
week; scale the cadence down to weekly `47 4 * * 0` if you deploy rarely):

```bash
sudo tee /etc/cron.d/thingery-docker-prune >/dev/null <<'CRON'
# daily build-cache prune (04:47 UTC). `builder prune -af` touches ONLY
# build-cache records — never images, containers, or volumes — and is a
# no-op (Total: 0B, exit 0) when there is nothing to reclaim. 04:47 sits
# outside deploy windows; don't run -a while a build is in progress.
47 4 * * * deploy docker builder prune -af >> /var/log/thingery-docker-prune.log 2>&1
CRON
sudo chmod 644 /etc/cron.d/thingery-docker-prune
sudo touch /var/log/thingery-docker-prune.log && sudo chown deploy:deploy /var/log/thingery-docker-prune.log
```

(`deploy` is in the `docker` group — same posture as §6b. The build cache is
daemon-global, so any docker-group user can prune it; no root needed.)

Why `-af` and not plain `-f`: without `-a`, `docker builder prune` only removes
**dangling** cache records, and with BuildKit effectively nothing dangles —
the daemon keeps every record reachable until it is explicitly pruned as
unused. The dangling-only pass lists the cache it found (`Total: 4.1GB`) but
reclaims `0B`, run after run — observed daily against 4.675GB of reclaimable
cache (ACTIVE=0, no builds running) before a single `builder prune -af` on the
same box freed 4.6GB. `-a` means "all unused cache"; it still has exactly one
target class: build-cache records. Named/tagged images, running containers, and
volumes are untouched, so rollbacks and data survive every run.

Why `docker builder prune` and not `docker system prune`: the latter also
removes stopped containers, unused networks, and dangling images — including
the previous release image you keep for rollback — and its `--volumes` variant
goes further still.

**Verify / drill** (any time; a manual run is safe and idempotent):

```bash
docker system df          # Build Cache row: SIZE / RECLAIMABLE before
# (there is no `docker builder df`; buildx never grew one — use system df)
docker builder prune -af   # run 1: per-record lines + Total reclaimed space
docker builder prune -af   # run 2, immediately: Total: 0B, exit 0 — idempotent
docker volume ls && docker images   # unchanged by the runs above
df -h /                    # Avail grew by ~the reclaimed size
```

A reclaim that reports a large `Total:` but `Total reclaimed space: 0B` is the
dangling-only trap — if you ever see it, your prune lost its `-a`.

**Rollback:** `sudo rm /etc/cron.d/thingery-docker-prune` — the prune stops and
the next rebuild starts filling the cache again; nothing else depends on it.
(If you also installed §6d, remove its lines/script separately — §6d lives in
the same cron file plus its own script.)

## 6d. Web image retention: count-based, rate-proof

Every web deploy leaves the previous release image on the box for rollback.
§5's `docker image prune -f` never touches it — a tagged previous release is
not dangling — so the pins accumulate. The tempting fix, an age-based prune of
unused images, keeps a rolling window:

```bash
docker image prune -a --filter "until=168h" -f   # keep unused images younger than 7d
```

A 7-day window is rate-proof in deploy **count** but not in deploy **rate**:
its ceiling is deploys-per-day × image-size × window-days, so it silently
re-breaks at the next deploy-rate increase. Observed on the flagship box:
at the normal 2–4 deploys/day of a ~413MB image the window held ~6–11GB at
steady state; during a burst of **9 distinct sha-pinned web images in 29h** it
held ~3.7GB of unused pins on top of steady state and helped drive the disk to
82% (3.5G free) — the same incident class that motivated §6c. Count-based
retention bounds the ceiling regardless of rate:

- the running deployed image (never deletable — in-use images are exempt from
  every `docker image prune`),
- the immediately-replaced image (the pin you would roll back to first),
- the 5 newest sha-pinned web images,

implemented as "**keep the 7 newest** `ghcr.io/thingery/platform-web:sha-*`
images, delete older sha- pins" (the running image is always among the newest;
the in-use exemption is a second, independent guard). Ceiling: 7 × 413MB plus
the `:main` tag ≈ **3.3GB whatever the deploy rate**. The age filter above
stays as a **backstop** for images the count-guard does not name (old app
images etc.) — it just can no longer grow the web-pin set without bound.

**App pins too (THI-3439).** The deploy wrapper's app pull path leaves the
same class of rollback pins on the box (`ghcr.io/thingery/thingery-app:sha-<commit>`;
~477MB gross per pin, though consecutive pins share base/npm-ci layers by
digest, so marginal growth per deploy is smaller). The retention script
therefore takes the repository as its **second argument** (default: the web
repo, so existing cron lines and wrappers keep working unchanged) and the
wrapper invokes it once per repo; the same 7-pin, in-use-exempt ceiling then
applies to the app set (≈3.3GB worst case), and the daily backstop below
gains a second cron line for the app repo.

### Install (on the VPS, one-time)

```bash
sudo tee /usr/local/bin/thingery-web-image-retention.sh >/dev/null <<'SCRIPT'
#!/bin/sh
# thingery-web-image-retention.sh — count-based retention for sha-pinned
# images (docs/deploy-vps.md §6d). Keeps the KEEP_N newest sha- pins of REPO
# (arg 2; default = the web repo, so existing cron lines and wrappers keep
# working); older pins are removed. Containers (running or stopped)
# referencing an image win: the in-use check runs even in apply mode.
# REPORT_ONLY=1 prints the plan and deletes nothing. Re-running after an
# apply is a no-op (idempotent).
set -eu
KEEP_N="${1:-7}"
REPO="${2:-ghcr.io/thingery/platform-web}"
DRY="${REPORT_ONLY:-0}"

# newest-first list of sha-pinned images (CreatedAt sorts lexically; all rows
# share the daemon's format). grep exits 1 on no match — keep that survivable.
pins=$(docker images --format '{{.CreatedAt}}|{{.Repository}}:{{.Tag}}' "$REPO" \
  | grep -E '\|'"$REPO"':sha-[0-9a-f]{40}$' | sort -r | cut -d'|' -f2 || true)
if [ -z "$pins" ]; then echo "retention: no sha- pins; nothing to do"; exit 0; fi

n_total=$(printf '%s\n' "$pins" | wc -l)
if [ "$n_total" -le "$KEEP_N" ]; then
  echo "retention: $n_total pins <= keep $KEEP_N; nothing to do"; exit 0
fi

echo "retention: $n_total pins, keep $KEEP_N, deleting oldest $((n_total - KEEP_N))"
printf '%s\n' "$pins" | sed -n "$((KEEP_N + 1)),\$p" | while IFS= read -r img; do
  if [ "$DRY" = "1" ]; then echo "retention: would rmi $img"; continue; fi
  if docker ps -a --filter "ancestor=$img" --format '{{.ID}}' | grep -q .; then
    echo "retention: SKIP in-use $img"; continue
  fi
  echo "retention: rmi $img"
  docker rmi "$img" >/dev/null
done
SCRIPT
sudo chown root:root /usr/local/bin/thingery-web-image-retention.sh
sudo chmod 0755 /usr/local/bin/thingery-web-image-retention.sh
```

Wire it into the §6c cron file — **append** with `tee -a`; re-running §6c's
full-file `tee` afterwards would drop this line:

```bash
sudo tee -a /etc/cron.d/thingery-docker-prune >/dev/null <<'CRON'
# count-based web image retention (§6d): keep the 7 newest sha- pins
# (~3.3GB ceiling), delete older pins. The until=168h line above stays
# as the backstop for images this guard does not name.
37 5 * * * deploy /usr/local/bin/thingery-web-image-retention.sh 7 >> /var/log/thingery-docker-prune.log 2>&1
# count-based app image retention (THI-3439): same guard for the
# thingery-app pins the deploy pull path leaves behind (~3.3GB ceiling)
37 5 * * * deploy /usr/local/bin/thingery-web-image-retention.sh 7 ghcr.io/thingery/thingery-app >> /var/log/thingery-docker-prune.log 2>&1
CRON
```

**Post-deploy invocation (the burst fix):** a daily cron lets a deploy burst
grow the pin set between runs — the 82% spike was 9 deploys in one day. Run
the script right after the deploy completes (§5/§5.0 wrapper, next to `docker image prune -f`; once
per repo since THI-3439); peak image disk is then bounded at ceiling + 1
in-flight image per repo. It is safe even if the new release later fails its
smoke: in-use images are exempt and the keep set covers rollback depth.

### Verify / drill (any time; dry-run first)

```bash
REPORT_ONLY=1 /usr/local/bin/thingery-web-image-retention.sh 7  # plan: would-rmi lines
REPORT_ONLY=1 /usr/local/bin/thingery-web-image-retention.sh 7 ghcr.io/thingery/thingery-app  # app pins: plan
df -h / && docker system df                                     # before
/usr/local/bin/thingery-web-image-retention.sh 7                # apply
/usr/local/bin/thingery-web-image-retention.sh 7 ghcr.io/thingery/thingery-app  # apply (app pins)
docker images ghcr.io/thingery/platform-web --format '{{.Repository}}:{{.Tag}}' | wc -l
REPORT_ONLY=1 /usr/local/bin/thingery-web-image-retention.sh 7  # "nothing to do" — idempotent
docker ps --format '{{.Names}} {{.Image}}'                      # running set unchanged
```

The in-use check and the newest-first ordering make the apply safe to re-run at
any time; a container exited but still referencing a pin (e.g. a staging stack)
skips instead of deleting.

**Rollback:** remove the cron lines (`sudo sed -i '/thingery-web-image-retention/d' /etc/cron.d/thingery-docker-prune`)
and the §5.0 wrapper retention lines; the script without wiring is inert. Deleted pins are
recoverable by re-pull from the registry (while the registry retains them —
keep registry retention ≥ local keep depth) or rebuild from the git SHA.

## 7. Logs: Caddy access log + container output

THI-312: container stdout/stderr stays on disk; THI-1330 extends that across deploy
**recreates**. The `app` service logs to the host's persistent systemd journal
(`logging: driver: journald`, `tag: thingery-app` in `docker-compose.prod.yml`) —
journal entries are keyed per-message, not per-container, so they survive the
countless `thingery-app-1` recreations an auto-deploy performs. `db`, `caddy`, and
the `web` overlay services keep the `json-file` driver with rotation
(`max-size: 10m`, `max-file: 3` per service). The Caddyfile has an access-log
directive (`log` in the `thingery.dev` site block), so each request logs client IP,
method, path, status, and User-Agent as one JSON line.

- **Read them:**
  `docker compose -f docker-compose.prod.yml -f /opt/thingery-web/docker-compose.web.yml logs caddy` (access log),
  `... logs app` or `docker logs thingery-app-1` (app — running container only), and
  `sudo journalctl -t thingery-app` (app — full history). `-f` follows,
  `--since -1h` / `--since "2026-11-23 22:30" --until "2026-11-24 06:10"` limit.
  (Note the leading dash on relative spans: journalctl parses `--since -168h`,
  but fails `--since 168h` with "Failed to parse timestamp" — docker's
  `--since 168h` is the opposite convention.)
- **Survives restarts and recreates (app, THI-1330):** restarts, crashes, VPS
  reboots, *and* deploy-driven recreates all keep app logs readable — the journal is
  written by the host daemon and outlives every container. Query a pre-deploy window
  even after the old container is gone:
  `sudo journalctl -t thingery-app --since ... --until ...`.
  (`CONTAINER_NAME=thingery-app-1` / `CONTAINER_ID_FULL=<id>` filters also work, as
  does `journalctl CONTAINER_NAME=... -f`.) `db`/`caddy` keep the THI-312 caveat:
  same-container restarts preserve their `json-file` logs; a recreate starts a
  fresh log file — nightly DB backups remain the durable record of state.
- **Bounded disk (app):** app stdout is small in practice (~0.4 MB/day observed;
  0.63 MB/day re-measured 2026-11-26 — ~6 MB/day is the whole-journal intake,
  so the 200M cap is roughly a month of headroom), and the journal is capped by
  the installed drop-in
  `/etc/systemd/journald.conf.d/thingery.conf` (`SystemMaxUse=200M`; install
  step in the platform deploy docs) — without it the default is ≤10% of the
  filesystem, stopping at 15% free. `journalctl --disk-usage` shows the total,
  `sudo journalctl --vacuum-size=500M`
  shrinks it on demand. Note journald applies rate limiting (~10k messages/30s);
  a pathological app burst would be sampled, not dropped silently — look for
  "Suppressed" lines. `json-file` services stay bounded at 3 × 10 MB each.
  Coverage boundary: app entries begin at the THI-1330 driver deploy
  (2026-11-24 07:19 UTC on the VPS) — trailing-7d app-log metrics reach back
  only that far, not to the vacuum cap.
- **Confidentiality:** access lines contain client IPs and user agents — operator
  data, not public data. The journal is root/`systemd-journal`-group-readable only.
  Do not paste raw access logs into public issues; strip IPs first.

## 8. Scaling later

- Bigger VPS: resize, reboot, done.
- Managed database: change `DATABASE_URL`, done.
- Watch disk: `df -h` — item images are blobs stored in the app container's
  `/app/uploads` (nightly backup in section 4), so disk grows with uploads;
  the DB itself stays small. Build cache grows with every rebuild too — bound
  it with the daily prune cron (§6c). Sha-pinned rollback images grow with
  every deploy — bound them with the count-based retention (§6d).
