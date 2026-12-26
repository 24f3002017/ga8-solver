#!/usr/bin/env bash
# Deploy script for the GA8 Q7 Merkle Vault Worker (SQLite Durable Object).
# Prerequisites: Node.js + npx wrangler login.
# Usage: ./deploy.sh
# Set ATTEST_KEY in the environment, or enter it at the hidden prompt.
set -euo pipefail
cd "$(dirname "$0")"

if [[ ! -f wrangler.toml ]]; then
  cp wrangler.toml.example wrangler.toml
  echo "Created wrangler.toml from wrangler.toml.example (gitignored)."
fi

if [[ -z "${ATTEST_KEY:-}" ]]; then
  echo "Enter ATTEST_KEY for npx wrangler secret put ATTEST_KEY (hidden input):"
  read -r -s ATTEST_KEY
  echo
fi

if [[ -z "${ATTEST_KEY:-}" ]]; then
  echo "ATTEST_KEY cannot be empty." >&2
  exit 1
fi

printf '%s' "$ATTEST_KEY" | npx wrangler secret put ATTEST_KEY
unset ATTEST_KEY
npx wrangler deploy
