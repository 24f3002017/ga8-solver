# Q6 ledger deployment

The included `worker.js` exports `StateDO` and uses `env.STATE`. Each run
has its own SQLite-backed Durable Object. One synchronous transaction stores
the operation key and updates the balance. Replaying a key returns the
current balance of its original account, even if the replay changes the payload.

The existing helper expects these routes at the Worker base URL.

- `POST /apply` accepts `run_id`, an idempotency `key` and `op` with
  `account` and `delta`. It returns `applied` and `balance`. Replaying a key
  in the same run must not apply the delta again.
- `GET /state?run_id=…` returns a `balances` object, including for a new run.
- `GET /attest?nonce=…` returns `proof`, the lowercase hexadecimal HMAC-SHA256
  of the UTF-8 nonce using the UTF-8 `ATTEST_KEY`.

Run `node q6/test_worker.mjs` with Node 22.19+ for local tests of concurrent
replays, run isolation, persistence, validation and HMAC. Deployment verification
checks `/state` and `/attest` without writing ledger operations.

Use the [browser deployment page](https://ga8-solver.pages.dev/deploy/) with
Q6 selected, or follow the [account deployment guide](../deploy/README.md)
with `Q6_ATTEST_KEY` configured. Use the verified URL as the Q6 `workerUrl`.
