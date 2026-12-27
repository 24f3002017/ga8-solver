# GA8 Q7: Merkle Vault Cloudflare Worker Starter Kit

Contains:
- `worker.mjs`: sanitized Cloudflare Worker template: `/`, `/attest`, `/reset`, `/append`, `/proof`.
- `wrangler.toml.example`: template config with SQLite-backed Durable Object (`MerkleLog`, Workers Free compatible).
- `deploy.sh`: copies config, sets `ATTEST_KEY` via hidden input, deploys.
- `test_q7.mjs`: local Node test suite (mock SQLite + real Web Crypto).

## Deploy

```bash
cd q7
cp wrangler.toml.example wrangler.toml   # gitignored
npx wrangler secret put ATTEST_KEY       # paste your secret; never commit it
npx wrangler deploy
```

Or run `./deploy.sh` (prompts for `ATTEST_KEY` without echoing it).

For GitHub Actions, set the repository secrets `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_API_TOKEN` and `Q7_ATTEST_KEY`. Manually run **Deploy Q7 or Q8 Worker**
with `q7` selected. The workflow uses the checked-in Wrangler template and
prints the deployment URL in the run output.

## Endpoints

- `GET /` -> `{ ok: true, service: "ga8-q7-merkle-vault" }`
- `GET /attest?nonce=<n>` -> `{ proof }`, `HMAC-SHA256(env.ATTEST_KEY, nonce)` lowercase hex (both UTF-8 strings).
- `POST /reset` `{ run_id }` -> `{ ok: true }`
- `POST /append` `{ run_id, data }` -> `{ index, leaf_hash, root }`
- `GET /proof?run_id=<id>&index=<i>` -> `{ leaf_hash, root, audit_path }`

RFC 6962 §2.1 / §2.1.1 hashing: `SHA-256(0x00 || utf8(data))` for leaves, `SHA-256(0x01 || left || right)` for internal nodes (raw 32-byte inputs), empty root `SHA-256("")`.

## Verify

```bash
cd q7
node test_q7.mjs

export WORKER_URL="https://ga8-q7-merkle-vault.<your-subdomain>.workers.dev"
curl "$WORKER_URL/"
curl -X POST "$WORKER_URL/reset" -H 'Content-Type: application/json' -d '{"run_id":"demo"}'
curl -X POST "$WORKER_URL/append" -H 'Content-Type: application/json' -d '{"run_id":"demo","data":"hello"}'
curl -G "$WORKER_URL/proof" --data-urlencode "run_id=demo" --data-urlencode "index=0"
```

Pass the deployed Worker URL to the exam helper with:
`GA8Helper.run(7, { url: "https://ga8-q7-merkle-vault.<your-subdomain>.workers.dev" })`
