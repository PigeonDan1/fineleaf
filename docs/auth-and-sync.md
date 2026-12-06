# Authentication & Database Sync Guide

## 1. Three-Tier Authentication (`AUTH_MODE`)

Configure `AUTH_MODE` in `.env` (local/Docker) or Worker secrets (Cloudflare/ChatGPT Sites).

### Tier 1: `AUTH_MODE=none` (Local Solo / Trusted LAN)
- **Use when**: Running Fineleaf locally on `127.0.0.1` for solo polishing with your local agent.
- **Behavior**: Opens directly into the workspace without a login form. Users appear as `AUTH_DEFAULT_USER` (default `Author`) and can edit their display name inline.
- **Warning**: Do **not** expose `AUTH_MODE=none` to the public internet.

### Tier 2: `AUTH_MODE=passcode` *(Default — Low-Friction Team Review)*
- **Env vars**:
  - `AUTH_PASSCODE` (required; legacy alias `REVIEW_PASSCODE` also accepted)
  - `AUTH_TOKEN_SECRET` (optional; falls back to auto-generated persistent key in `review_config` table)
- **Behavior**: Co-authors enter any display name + the shared team passcode. Ideal for fast paper-deadline sprints where managing individual passwords creates friction.

### Tier 3: `AUTH_MODE=accounts` *(Persistent Multi-User Database Auth)*
- **Env vars**:
  - `AUTH_MODE=accounts`
  - `AUTH_ALLOW_SIGNUP=true|false` (default `true`; set `false` for invite-only provisioning via CLI/admin)
  - `AUTH_INVITE_CODE=<optional-secret>` (if set, self-registration requires matching invite code)
  - `AUTH_TOKEN_SECRET` (recommended 32+ random bytes)
- **Security design**:
  - Zero-dependency Web Crypto `PBKDF2-SHA256` (`100,000` iterations, `16`-byte per-user random salt) stored in `review_users` inside SQLite/D1. Works identically in Node 24 and Cloudflare Workers.
  - First registered account automatically receives `role = 'admin'`.
  - Tokens include `token_version` (`tv`), allowing instant session revocation via `fineleaf.py user passwd` or role/user changes.
- **Account Management CLI** (uses `SYNC_API_KEY`):
  ```bash
  python3 src/cli/fineleaf.py user list
  python3 src/cli/fineleaf.py user add --username alice --email alice@lab.edu --role reviewer
  python3 src/cli/fineleaf.py user passwd --username alice
  python3 src/cli/fineleaf.py user delete --username alice
  ```

---

## 2. Sync Authentication (`SYNC_API_KEY`)

Machine-to-server operations (`pull`, `push-paper`, `push-pdf`, `push-comments`, `user`, `db-export`, `db-import`) send `X-Sync-Key` + `X-Sync-Actor`.

- Always configure a dedicated high-entropy `SYNC_API_KEY` in production (`openssl rand -hex 24`).
- For convenience in `passcode` mode during quick local testing, if `SYNC_API_KEY` is omitted, Fineleaf derives the sync check from `AUTH_PASSCODE`. Once you deploy publicly, set an explicit `SYNC_API_KEY`.

---

## 3. Local ↔ Cloud Database Synchronization & Backups

Fineleaf stores everything (paper JSON, active & archived threads, replies, audit log, compiled PDF binary & block coordinate map, user accounts) in SQLite (local/Docker) or D1 (Cloudflare/ChatGPT Sites).

### Export a Full Portable Snapshot
```bash
FINELEAF_URL=https://your-site.workers.dev \
FINELEAF_SYNC_KEY=... \
python3 src/cli/fineleaf.py db-export backup-2026-12-06.json
```

### Restore or Migrate to Another Environment (e.g., Local SQLite → Cloudflare D1, or Cloud → Local Backup)
```bash
FINELEAF_URL=http://localhost:3456 \
FINELEAF_SYNC_KEY=... \
python3 src/cli/fineleaf.py db-import backup-2026-12-06.json
```

> [!IMPORTANT]
> Snapshots exported in `accounts` mode contain salted password hashes and PDF blobs. Store backup files outside Git (never commit them) and keep permissions restrictive (`chmod 600`).
