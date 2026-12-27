# Q6 ledger deployment

This directory provides a Wrangler template for a new ledger deployment.
Supply your own `worker.js` with the `StateDO` export and `env.STATE` binding.
For a different implementation, match the entry point, class, binding and
migration to that implementation before deploying.

From the directory containing your Worker, copy the template to
`wrangler.toml`, configure any required secrets through Wrangler, then run
`npx wrangler deploy`. Use the ledger base URL that serves `/apply`,
`/state` and `/attest` as the Q6 `workerUrl`.
