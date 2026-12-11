# Cloudflare EmDash 1.7.1 Verification Lab

Reproducible offline verification environment for **Cloudflare EmDash (`emdash` 1.7.1 / Astro 7.5.0 / Node.js v22.24.0)**.

## What This Lab Verifies

1. **Node.js + SQLite vs Cloudflare Workers (D1 + R2) configuration diff** (`node-blog/` vs `cf-blog/`)
2. **Public page JS payload & SSR latency** (100 Japanese blog posts seeded into SQLite via `emdash seed`)
3. **Japanese Full-Text Search (SQLite FTS5)**: default `porter unicode61` vs `trigram` tokenizer (including 2-char vs 3+ char Japanese queries)
4. **Unauthenticated MCP endpoint guard** (`/_emdash/api/mcp` returning HTTP `401`)
5. **WordPress WXR import pipeline** (`emdash import wordpress --prepare` / `--execute`)

## Reproduce Safely with Docker (`--ignore-scripts` + `--network=none`)

1. Install dependencies inside an isolated container (`--ignore-scripts`):

```bash
docker run --rm --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$(pwd):/work" -w /work/node-blog \
  node:22-slim npm install --ignore-scripts
```

2. Build and run the verification suite offline (`--network=none`):

```bash
docker run --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$(pwd):/work" -w /work/node-blog \
  node:22-slim sh -c 'ASTRO_TELEMETRY_DISABLED=1 XDG_CONFIG_HOME=/tmp HOME=/tmp node ./node_modules/.bin/astro build'

docker run --rm --network=none --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$(pwd):/work" -w /work \
  node:22-slim node /work/verify-emdash.mjs
```

Measured outputs are written to `verification-results.json`.
