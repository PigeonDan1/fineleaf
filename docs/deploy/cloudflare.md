# Deploy to Cloudflare Workers + D1

Run Fineleaf globally at the edge with zero servers to maintain, backed by Cloudflare D1 SQLite.

## Prerequisites

- Cloudflare account + Wrangler CLI (`npm i -g wrangler` or `npx wrangler`)
- Node.js `>= 24.0.0` & Python `>= 3.10` (`pip install pymupdf`)

## Steps

1. **Parse your paper locally first** (so figures and initial JSON are bundled into the Worker):
   ```bash
   python3 src/cli/fineleaf.py build
   ```

2. **Create a D1 database**:
   ```bash
   npx wrangler d1 create fineleaf-db
   ```
   Copy `wrangler.toml.example` to `wrangler.toml` and paste your `database_id`.

3. **Apply schema migrations**:
   ```bash
   npx wrangler d1 execute fineleaf-db --remote --file=drizzle/0000_init.sql
   ```

4. **Build the Worker bundle**:
   ```bash
   npm run build:worker
   ```
   This packages `public/`, `src/core/`, `drizzle/`, and `paper_data.json` into `dist/worker/`.

5. **Configure Secrets**:
   ```bash
   npx wrangler secret put SYNC_API_KEY
   npx wrangler secret put AUTH_TOKEN_SECRET
   # If AUTH_MODE = "passcode":
   npx wrangler secret put AUTH_PASSCODE_OWNER
   npx wrangler secret put AUTH_PASSCODE_AUTHOR
   npx wrangler secret put AUTH_PASSCODE_REVIEWER
   # Or if AUTH_MODE = "accounts" (set AUTH_MODE = "accounts" in wrangler.toml [vars]):
   npx wrangler secret put AUTH_INVITE_AUTHOR
   npx wrangler secret put AUTH_INVITE_REVIEWER
   ```

6. **Deploy & Push PDF**:
   ```bash
   npx wrangler deploy
   FINELEAF_URL=https://fineleaf.<your-subdomain>.workers.dev \
     python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
   ```

> [!TIP]
> You can later pull a full backup to your local machine anytime using `fineleaf.py db-export backup.json`.
