# Deploy to ChatGPT Sites

Fineleaf's `dist/worker/` build is designed to drop cleanly into Workers/D1 environments such as **ChatGPT Sites**.

## Steps

1. **Build paper locally**:
   ```bash
   python3 src/cli/fineleaf.py build
   ```

2. **Build the unified Worker bundle**:
   ```bash
   npm run build:worker
   ```
   Verify `dist/worker/index.js` and `drizzle/0000_init.sql` exist.

3. **Configure Hosting Metadata**:
   Copy `.openai/hosting.json.example` to `.openai/hosting.json` with your Sites project ID and D1 binding (`DB`).

4. **Configure Environment Variables / Secrets**:
   - `AUTH_MODE`: `passcode` or `accounts`
   - `AUTH_PASSCODE_OWNER`, `AUTH_PASSCODE_AUTHOR`, and `AUTH_PASSCODE_REVIEWER` for `passcode` mode. For `accounts` mode, use `AUTH_ALLOW_SIGNUP` and the optional `AUTH_INVITE_AUTHOR` and `AUTH_INVITE_REVIEWER`.
   - `SYNC_API_KEY` (strong random secret for CLI sync)
   - `AUTH_TOKEN_SECRET` (32+ byte signing secret)

5. **Run D1 Migration & Publish**:
   Apply `drizzle/0000_init.sql` to the bound D1 database and deploy `dist/worker/index.js`.

6. **Verify Health & Upload PDF**:
   ```bash
   curl -fsSL https://<your-site>/api/health
   FINELEAF_URL=https://<your-site> python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
   ```
