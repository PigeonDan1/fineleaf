# Deploy with Docker, Google Cloud Run (Gemini Cloud), or Any VPS

Use the included `Dockerfile` (Node 24 slim image) to deploy Fineleaf on **Google Cloud Run**, **Fly.io**, **Railway**, **Render**, or any Linux VPS behind Caddy/Nginx.

## 1. Local / VPS via Docker Compose

```bash
python3 src/cli/fineleaf.py init
# Edit .env to pick an auth mode. The initializer generates role passcodes and sync credentials.
python3 src/cli/fineleaf.py build
docker compose up -d --build
```

The `compose` setup mounts the named Docker volume `fineleaf-data` at `/app/data` for persistent SQLite storage (`/app/data/fineleaf.db`). Parsed `public/paper_data.json` and `public/figures/` are baked into the image at build time or updated afterward via CLI (`push-paper`/`push-pdf`).

## 2. Google Cloud Run (Gemini Cloud)

Because Cloud Run containers are stateless by default, mount **Cloud Storage FUSE** or a persistent volume on `/app/data` (or run on a Compute Engine VM with `docker compose` / Cloud Run + persistent NFS/Litestream), and bake your parsed `public/paper_data.json` + `public/figures/` into the image or sync them via CLI after startup.

```bash
# Build & push container
gcloud builds submit --tag gcr.io/<PROJECT_ID>/fineleaf

# Deploy with secrets
gcloud run deploy fineleaf \
  --image gcr.io/<PROJECT_ID>/fineleaf \
  --platform managed \
  --allow-unauthenticated \
  --set-env-vars AUTH_MODE=accounts,AUTH_ALLOW_SIGNUP=false \
  --set-secrets AUTH_TOKEN_SECRET=fineleaf-token-secret:latest,SYNC_API_KEY=fineleaf-sync-key:latest
```

Set `FINELEAF_URL` to the service URL and `SYNC_API_KEY` to the deployed sync key in your local environment. Provision the owner and publish your paper and PDF.
```bash
python3 src/cli/fineleaf.py user add --username editor --role owner
python3 src/cli/fineleaf.py push-paper
python3 src/cli/fineleaf.py push-pdf /path/to/main.pdf
```

To open signup, configure the Author and Reviewer invite codes and enable `AUTH_ALLOW_SIGNUP`. See the [authentication guide](../auth-and-sync.md) for share links.

## 3. Bare-Metal Linux VPS (systemd + Caddy)

Run `node src/adapters/node.mjs` on `HOST=127.0.0.1 PORT=3456` under `systemd`, and let Caddy handle automatic TLS:
```caddyfile
review.yourdomain.com {
    reverse_proxy 127.0.0.1:3456
}
```
