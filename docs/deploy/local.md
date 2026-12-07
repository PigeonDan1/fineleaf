# Deploy Locally (Node 24 + Built-in SQLite)

The simplest way to run Fineleaf — zero `npm install` dependencies, single WAL-backed SQLite file (`./data/fineleaf.db`).

## Prerequisites

- **Node.js `>= 24.0.0`** (provides built-in `node:sqlite`)
- **Python `>= 3.10`** + **`pymupdf`** (`pip install pymupdf`) for PDF coordinate mapping and PDF-to-PNG figure conversion

## Steps

1. **Initialize configuration**:
   ```bash
   python3 src/cli/fineleaf.py init \
     --tex /abs/path/to/paper/main.tex \
     --pdf /abs/path/to/paper/main.pdf
   ```
   Edit `.env` to choose your `AUTH_MODE` (`none` for solo local, `passcode` for team sharing with separate role codes, or `accounts` for persistent user accounts). The [authentication guide](../auth-and-sync.md) covers share links and account setup.

2. **Parse LaTeX & verify locally**:
   ```bash
   python3 src/cli/fineleaf.py build --pdf /abs/path/to/paper/main.pdf
   ```

3. **Start the server**:
   ```bash
   npm start
   ```
   Visit `http://localhost:3456`.

4. **Push PDF binary + coordinate map** (into `./data/fineleaf.db`):
   ```bash
   python3 src/cli/fineleaf.py push-pdf /abs/path/to/paper/main.pdf
   ```

5. **Expose temporarily to collaborators (optional)**:
   If hosting on your workstation for a co-author sprint, put Caddy/Nginx or Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:3456`) in front of port `3456` with `AUTH_MODE=passcode` or `accounts`.
