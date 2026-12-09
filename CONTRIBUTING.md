# Contributing to Fineleaf

Thank you for helping improve **Fineleaf**!

## Core Engineering Principles

1. **Zero external npm runtime dependencies**: Keep `src/core/` and `src/adapters/` built exclusively on standard Web APIs + Node 24 built-ins (`node:sqlite`, `node:http`, `node:crypto`).
2. **Runtime parity**: `src/core/` must run identically in Node 24 and Cloudflare Workers / D1. Avoid Node-only APIs inside `src/core/`.
3. **Subpath portability**: Every asset path in `public/` and `site/` must be relative (`./...` or `import.meta.url`) so static demos and reverse-proxied subpath installs work without rewriting URLs.
4. **Keep LaTeX compilation out of scope**: Fineleaf focuses on collaborative review, anchored threads, synchronized PDF reading, and clean sync back to local `.tex`.

## Running the Test Suite

```bash
# Run full unit & integration suite (Node core/avatars + Python parser/CLI)
npm test

# Or run individual suites directly:
python3 -m unittest discover -s tests -p "test_*.py"
node --test tests/test_server.mjs tests/test_avatars.mjs

# Build Cloudflare/Sites worker bundle
npm run build:worker

# Run end-to-end Playwright browser tests (live server + static demo)
npm run test:browser
```

## Host Integrations

IDE and agent-workspace integrations live in `integrations/<host>/` (only when host-specific manifests, bridge code, or config templates are needed) paired with a dedicated guide in `docs/integrations/<host>.md`. Keep root `package.json` dependency-free and reference `../../public/` and `../../src/core/` directly rather than vendoring copies. See [integrations/README.md](./integrations/README.md) for the full contract.

## Submitting Changes

- Ensure zero project-specific test fixtures or secrets are committed.
- Add regression tests for parser edge cases, anchor matching, or auth behaviors.
- Verify both `EN` and `中文` UI locales when changing UI strings.
