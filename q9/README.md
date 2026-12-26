# GA8 Q9 — Transcript Dataset & Cloudflare Worker Starter Kit

Contains:
- `transcripts/` — 357 timestamped TDS lecture transcript JSON files (`{ video_id, title, segments }`).
- `catalog.json` — Public course video catalog.
- `unavailable.json` — 20 video IDs that were unavailable or had captions disabled.
- `worker.mjs` — Sanitized Cloudflare Worker template (`/search`, `/ingest`, `/<SKILL_PATH>/SKILL.md`).
- `wrangler.toml.example` — Template config with placeholder IDs (zero personal credentials).
- `chunks.py` — Sliding-window transcript chunker (75s window, 55s stride).
- `upload.py` — Batch uploader reading `WORKER_URL` and `UPLOAD_KEY` from environment variables.
- `deploy.sh` — 3-step deploy script.
- `search.py` — Optional local BM25 search CLI (no Cloudflare required).

## 3-Step Deploy

```bash
# 1. Generate wrangler.toml and create your D1 database
STEP=1 ./deploy.sh
npx wrangler d1 create ga8-q9-clips
# Paste the returned database_id into wrangler.toml

# 2. Set UPLOAD_KEY secret and deploy the Worker
export UPLOAD_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
STEP=2 ./deploy.sh

# 3. Upload all 357 transcripts into D1
export WORKER_URL="https://ga8-q9-transcript-search.<your-subdomain>.workers.dev"
STEP=3 ./deploy.sh
```

## Verify

```bash
curl -G "$WORKER_URL/search" --data-urlencode "q=cloud run deploy"
curl "$WORKER_URL/<YOUR_SKILL_PATH>/SKILL.md"
```

## Local Search (Optional)

```bash
python3 search.py "cloud run deploy"
```
