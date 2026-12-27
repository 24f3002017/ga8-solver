# Q6 ledger deployment

**The Q6 Worker implementation is missing.** This directory contains a
Wrangler template for a separately supplied `worker.js` exporting `StateDO`
and using `env.STATE`. Match the entry point, bindings and migrations in
`wrangler.toml.example` to your implementation. Keep secrets out of the config.

The existing helper expects these routes at the Worker base URL.

- `POST /apply` accepts `run_id`, an idempotency `key` and `op` with
  `account` and `delta`. It returns `applied` and `balance`. Replaying a key
  in the same run must not apply the delta again.
- `GET /state?run_id=…` returns a `balances` object, including for a new run.
- `GET /attest?nonce=…` returns `proof`, the lowercase hexadecimal HMAC-SHA256
  of the UTF-8 nonce using the UTF-8 `ATTEST_KEY`.

Supply persistent, isolated ledger state, atomic duplicate handling and
browser-compatible CORS for the required routes. The workflow checks only
`/state` and `/attest`. It cannot confirm the ledger's write semantics.

Once you have the implementation, follow the [deployment guide](../deploy/README.md)
with `q6` selected and `Q6_ATTEST_KEY` configured. Use the verified URL as the
Q6 `workerUrl`.
