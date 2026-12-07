# Authentication and Database Sync

Set `AUTH_MODE` in `.env` for Node or Docker, or in your Worker configuration.

If Fineleaf reports `ERR_SCHEMA_UNSUPPORTED`, initialize a fresh SQLite or D1 database with the current schema. To restore data into it, use a snapshot exported by the current version.

## Workspace roles

| Role | Permissions |
| --- | --- |
| Reviewer | Read the paper, PDF, and history. Start threads, reply with suggestions, update their own display name, and edit or delete their own messages. |
| Author | Do everything a reviewer can do. Accept suggestions, undo acceptance, dismiss threads, and restore them. |
| Owner | Do everything an author can do. Delete any human message for moderation (editing remains restricted to each user’s own messages), post AI-attributed replies, copy share links, manage accounts, queue or cancel a Flush request, sync drafts, and import or export the database. |

Fineleaf checks message ownership against the actor ID recorded on each message. Every signed-in user can update their display name via **Edit name** across `none`, `passcode`, and `accounts` modes while preserving their actor ID and active session. Display names can be shared in `none` and `passcode` modes and do not grant editing rights to another user’s messages. Changing or removing an accepted proposal clears its acceptance so the new text can be reviewed.

## Authentication modes

### Local solo mode

Set `AUTH_MODE=none` to open a local workspace as Owner. Set `AUTH_DEFAULT_USER` to choose the initial display name. Fineleaf uses `Author` when it is empty. You can edit the name in the workspace and keep the same actor ID for that session. Bind this mode to loopback for solo use.

### Passcode mode

Set `AUTH_MODE=passcode` and configure `AUTH_PASSCODE_OWNER`, `AUTH_PASSCODE_AUTHOR`, and `AUTH_PASSCODE_REVIEWER` for the roles you intend to use. Each configured passcode must be distinct, and at least one role must have a passcode. `fineleaf.py init` generates all three.

The passcode determines the role. Fineleaf creates a separate actor ID each time someone signs in, even when two people enter the same display name. Rotating or removing a passcode revokes existing sessions for that role. Keep the browser session active to retain editing access to your earlier messages.

### Accounts mode

Set `AUTH_MODE=accounts` for persistent accounts. The first signup creates the Owner only when the account table is empty. To provision accounts through the CLI, create the Owner first.

If you set `AUTH_INVITE_AUTHOR` or `AUTH_INVITE_REVIEWER`, signup requires a matching invite code. Configure distinct values when you enable both roles. After the owner is established, the code assigns the corresponding role. With open signup and no invite codes, new accounts receive Reviewer. Set `AUTH_ALLOW_SIGNUP=false` to provision accounts through the CLI.

Passwords use salted PBKDF2-SHA256. An account keeps the same actor ID across sign-ins. Password changes, role changes, and ownership transfer revoke affected sessions. Each workspace can have one account owner. Transfer ownership before removing that account or assigning it a different role.

Importing a snapshot revokes all account sessions. After a restore, sign in again with the credentials in the restored database.

```bash
python3 src/cli/fineleaf.py user add --username editor --email editor@example.org --role owner
python3 src/cli/fineleaf.py user add --username alice --email alice@example.org --role reviewer
python3 src/cli/fineleaf.py user list
python3 src/cli/fineleaf.py user role alice author
python3 src/cli/fineleaf.py user transfer-owner alice
python3 src/cli/fineleaf.py user passwd editor
python3 src/cli/fineleaf.py user delete editor
```

The transfer promotes Alice and changes the previous owner's role to Author in the same transaction. Both users sign in again to receive their new roles. The API accepts `{"transferOwner":true}` on `PATCH /api/admin/users/:id`.

Set `AUTH_TOKEN_SECRET` to a random 32-byte or longer value on hosted deployments. Fineleaf stores a generated signing key in its database when you leave the setting empty.

## Share links

As Owner, open **Share Links** in the workspace header and copy the link for Author or Reviewer. Passcode links prefill the passcode field. Account links open the signup form and prefill the invite code. Account links are available for configured invite codes while signup is enabled.

Fineleaf puts the code in the `#code=` fragment so the browser does not send it in the HTTP request. The app removes the fragment as soon as it reads it. A share link grants access to anyone who has it, so send it to the intended collaborators. The Owner role is available through direct sign-in.

## Sync authentication

Set a dedicated, random `SYNC_API_KEY` on the server and in the CLI environment. The CLI sends it as `X-Sync-Key` and labels audit entries with `X-Sync-Actor`. Set `FINELEAF_AGENT_NAME` to choose the audit name. The CLI can also use a signed user token supplied as `FINELEAF_TOKEN`, subject to that role's permissions.

## Flush API

A signed-in owner can queue a request with `POST /api/flushes` and cancel a queued request with `DELETE /api/flushes/:id`. A watcher using an owner token or the sync key can claim a request with `POST /api/sync/flushes/claim` and report its outcome with `POST /api/sync/flushes/:id/complete`. Completion accepts a `status` of `completed` or `failed` and an optional `summary`. The watcher sends the `claimedAt` value it received when claiming the request so completion applies to that claim.

The watcher saves a unique attempt ID before it claims a request. If the response is lost, it can reuse that ID after a restart and retrieve the original claim.

Authenticated collaborators can see current and recent request statuses through `GET /api/state` and `GET /api/flushes`. The owner and sync credentials can also read the instruction, captured thread IDs, and summary. Queueing, canceling, claiming, and finishing requests create audit entries.

## Local and cloud backups

Fineleaf stores the paper, threads, replies, audit log, Flush requests, compiled PDF and block map, and user accounts in SQLite or D1. Restoring a snapshot preserves queued requests. The restore marks a running request as failed because its watcher ran against the source database.

### Export a Full Portable Snapshot
```bash
FINELEAF_URL=https://your-site.workers.dev \
SYNC_API_KEY=... \
python3 src/cli/fineleaf.py db-export backup-2026-12-06.json
```

### Restore or Migrate to Another Environment (e.g., Local SQLite → Cloudflare D1, or Cloud → Local Backup)
```bash
FINELEAF_URL=http://localhost:3456 \
SYNC_API_KEY=... \
python3 src/cli/fineleaf.py db-import backup-2026-12-06.json
```

> [!IMPORTANT]
> Snapshots contain private review material and can include salted password hashes. Store backup files outside Git and restrict access to their owner (`chmod 600`).
