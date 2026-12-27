# Deploy your own GA8 Worker

Use a private repository you control. Each repository can host one or more
Workers. The workflow deploys one question per run to your own Cloudflare
account. It does not use a temporary account, so there is no claim link.

## One-time setup

1. Copy the solver into a private GitHub repository you own. Include
   `.github/workflows/deploy-workers.yml`, `deploy/` and the relevant question
   directory on your default branch. Enable GitHub Actions. For a separate
   repository per question, include only that question's directory.
2. Use the included Q7 or Q8 Worker, or supply your own compatible implementation.
   The workflow reads `qN/wrangler.toml` if present, otherwise
   `qN/wrangler.toml.example`. The local `wrangler.toml` is gitignored, so put
   non-secret settings in the checked-in template. Use a standalone Worker
   with a `workers.dev` endpoint, no custom routes and an `ATTEST_KEY` binding.
   [Q6 needs a ledger implementation](../q6/README.md).
3. In Cloudflare, register a `workers.dev` subdomain and create an API token
   with **Edit Cloudflare Workers** limited to your account. In your GitHub
   repository under **Settings → Secrets and variables → Actions**, set
   `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and the applicable
   `Q6_ATTEST_KEY`, `Q7_ATTEST_KEY` or `Q8_ATTEST_KEY` as repository secrets.
   Use the corresponding question's key exactly as provided. Never put keys
   in code, a command argument, a browser console or a workflow input.
4. To choose a persistent Worker name, set the repository variable
   `Q6_WORKER_NAME`, `Q7_WORKER_NAME` or `Q8_WORKER_NAME`. A per-run override
   takes precedence. Otherwise the workflow uses the Wrangler name. Choose
   a distinct name to avoid replacing another Worker in your account.

## Run

**GitHub without a token.** Open **Actions → Deploy GA8 Worker → Run workflow**
in your repository. Choose the trusted branch and question. The workflow
builds, deploys, verifies and posts the URL in the run summary. The URL-only
artifact expires after one day. Keep the repository private.

**Automatic dispatch and monitoring.** From a trusted checkout with Python
3.11+, run the command below with your own repository and question. Use
`--branch` for a default branch other than `main` and `--name` for a one-run
name override.

```sh
python3 deploy/launch.py owner/repository q7
```

Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new)
with a short expiry, access to only that repository, and **Actions read and
write** plus GitHub's mandatory metadata permission. The launcher prompts
for the token with echo disabled, uses it only for GitHub API requests and
does not store it. It follows the exact run ID and returns the verified URL.
Use the GitHub interface if you prefer to avoid creating a token.

## Verification and recovery

- The workflow checks Q7/Q8 service identity at `/` or the Q6 balance map at
  `/state`, then compares the HMAC for a fresh random nonce at `/attest`.
  These checks do not exercise the solution logic or submit answers.
- The workflow retries transient endpoint failures up to five attempts.
  The launcher retries transient GitHub reads, never automatically repeats
  a dispatch and stops monitoring after 12 minutes. Check the linked run
  before retrying. A timeout or failed verification can leave a deployed Worker.
- For missing configuration, check the selected directory, Worker entry point,
  account-scoped token, attestation secret and subdomain. A failed attestation
  can indicate an incorrect key or binding. Correct the setup and dispatch again.
- Keep authorization separate from the exam. Use only the verified URL there.
  GitHub Actions and Cloudflare usage are subject to your accounts' quotas.
