# Deploy your own GA8 Worker

## Browser deployment (single fine-grained token)

Open the [deployment page](https://ga8-solver.pages.dev/deploy/) in a separate
tab (the console helper opens it automatically when Q6–Q8 URLs are empty). It
installs only the selected Workers and preview workflow into your private
repository, encrypts your attestation keys for GitHub Actions, triggers and
monitors the workflow run, verifies each Worker, and returns the Cloudflare
claim link. No GitHub App, Cloudflare API token, terminal command, or second
GitHub token is needed.

### 1. Create a private repository

Create a new **Private** repository in your personal GitHub account (leave it
empty or initialize it with a README).

> **Limitation — why automatic repository creation is not used:** GitHub does
> not allow a single fine-grained personal access token to both create a brand-new
> repository and restrict itself to that one repository. Enabling automatic
> creation (`Repository creation: write` or `Administration: write`) alongside
> `Contents`, `Workflows`, `Actions`, and `Secrets` write would require
> **All repositories** access. Creating the private repository first keeps your
> single token strictly limited to that one repository.

### 2. Create one fine-grained GitHub token

Open [GitHub fine-grained tokens](https://github.com/settings/personal-access-tokens/new)
and create a short-lived token (e.g., 1–7 days expiry):

- **Resource owner:** your personal GitHub account
- **Repository access:** **Only select repositories** → choose only the new private repository
- **Repository permissions:**
  - **Actions:** Read and write
  - **Contents:** Read and write
  - **Secrets:** Read and write
  - **Workflows:** Read and write
  - *(Metadata: Read-only is added automatically by GitHub)*

Classic tokens (`ghp_...`) are rejected to prevent overly broad access.

### 3. Deploy and claim

1. Enter your private repository (`owner/repo` or full `https://github.com/owner/repo` URL), paste the fine-grained token (`github_pat_...`), select Q6, Q7 or Q8, enter your attestation keys, and accept Cloudflare's preview terms.
2. Click **Deploy selected Workers** and keep the tab open. The token and keys stay in memory only inside this isolated tab and are cleared immediately after dispatch. Attestation keys are sealed in-browser with libsodium before upload to GitHub Actions Secrets.
3. The page installs the selected Workers (without overwriting unrelated files), triggers and monitors the exact GitHub Actions run, and opens the encrypted receipt (`preview-result.bin`). If your browser blocks the automatic download, download the encrypted artifact from the linked run and open it in the same tab.
4. Open **Claim on Cloudflare** within 60 minutes of creation so the temporary account does not expire. When opened from the exam console helper, the verified Worker URLs are sent back to the exam page automatically over a one-way `MessageChannel`.
5. Delete or revoke your fine-grained GitHub token once deployment finishes.

The browser page uses locally served libsodium and libsodium-wrappers 0.9.0
for sealed boxes. After changing any Worker, its config or the preview
workflow, regenerate the public bundle with `python3 deploy/build_browser.py`.

### Troubleshooting

- **HTTP 401 (Invalid or expired token):** Confirm you pasted the full, unexpired `github_pat_...` value.
- **HTTP 403 (Insufficient permissions):** Ensure the token grants **Read and write** for **Actions**, **Contents**, **Secrets**, and **Workflows** on the selected repository.
- **HTTP 403 / 429 (Rate limit):** Wait until the reset window shown in the error message.
- **HTTP 404 (Repository not found):** Verify `owner/repo` and confirm the repository is selected under **Only select repositories**.
- **Public or foreign repository rejected:** Only private repositories owned by the same personal account as the token are accepted.
- **Existing files detected:** Use a new empty private repository so unrelated files are never overwritten.
- **Workflow failed or timed out:** Follow the linked GitHub Actions run URL to inspect the failed step before retrying.

## Permanent account deployment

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
   [Q6 includes a SQLite ledger](../q6/README.md).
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
