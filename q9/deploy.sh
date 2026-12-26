#!/usr/bin/env bash
# 3-step deploy script for the GA8 Q9 Transcript Search Worker.
# Prerequisites: Node.js + npx wrangler login + Python 3.10+.
# Usage:
#   STEP=1 ./deploy.sh   # Create D1 DB and copy wrangler.toml template
#   STEP=2 ./deploy.sh   # Set secrets and deploy Worker
#   STEP=3 ./deploy.sh   # Upload all 357 pre-exported transcripts

set -euo pipefail
cd "$(dirname "$0")"

STEP="${STEP:-all}"

if [[ "$STEP" == "1" || "$STEP" == "all" ]]; then
  echo "=== Step 1/3: Prepare config and D1 database ==="
  if [[ ! -f wrangler.toml ]]; then
    cp wrangler.toml.example wrangler.toml
    SKILL_UUID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
    python3 -c "
from pathlib import Path
p = Path('wrangler.toml')
p.write_text(p.read_text().replace('REPLACE_WITH_UUID', '${SKILL_UUID}'))
"
    echo "Created wrangler.toml with generated SKILL_PATH=${SKILL_UUID}"
  fi
  echo "Run: npx wrangler d1 create ga8-q9-clips"
  echo "Then paste the returned database_id into wrangler.toml."
  if [[ "$STEP" == "1" ]]; then
    exit 0
  fi
fi

if [[ "$STEP" == "2" || "$STEP" == "all" ]]; then
  echo "=== Step 2/3: Set UPLOAD_KEY secret and deploy Worker ==="
  if [[ -z "${UPLOAD_KEY:-}" ]]; then
    UPLOAD_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
    echo "Generated ephemeral UPLOAD_KEY (store it safely if re-uploading)."
  fi
  printf '%s' "$UPLOAD_KEY" | npx wrangler secret put UPLOAD_KEY
  npx wrangler deploy
  if [[ "$STEP" == "2" ]]; then
    exit 0
  fi
fi

if [[ "$STEP" == "3" || "$STEP" == "all" ]]; then
  echo "=== Step 3/3: Upload 357 transcripts to Worker D1 ==="
  if [[ -z "${WORKER_URL:-}" || -z "${UPLOAD_KEY:-}" ]]; then
    echo "Set WORKER_URL and UPLOAD_KEY first, e.g.:"
    echo "  WORKER_URL='https://ga8-q9-transcript-search.<subdomain>.workers.dev' UPLOAD_KEY='<key>' STEP=3 ./deploy.sh"
    exit 1
  fi
  WORKER_URL="$WORKER_URL" UPLOAD_KEY="$UPLOAD_KEY" python3 upload.py
fi
