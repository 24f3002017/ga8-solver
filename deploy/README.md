# Deploy your own GA8 Worker

## Browser deployment

Open the [deployment page](https://ga8-solver.pages.dev/deploy/) in a separate
tab. It creates a private GitHub repository, installs only the selected
Workers and preview workflow, encrypts the selected keys for GitHub Actions
and follows the run. No Cloudflare API token or terminal is needed.

1. Choose Q6, Q7 or Q8, enter your own attestation keys, and review the
   Cloudflare preview terms. Leave the suggested repository and Worker names
   or customize them.
2. Click **Authorize on GitHub and deploy**. Allow the popup. For a first
   deployment, install the GitHub App on your personal account and approve
   its authorization. Use **Only select repositories** and leave unrelated
   repositories unchecked. Cancel if GitHub requires broader access.
   If already installed, tick the corresponding box before starting.
3. Leave the tab open. The App creates the private repository, installs the
   workflow and starts deployment. The page polls the run, verifies the
   result and opens the encrypted receipt. If the browser blocks the download,
   select the encrypted file from the linked run in the same tab.
4. Claim your temporary Cloudflare account within 60 minutes of creation.
   Only the initiating tab holds the private receipt key. Closing it before
   opening the receipt requires a new deployment. You can uninstall the
   GitHub App once you have the URLs and claim link.

No personal access token, Cloudflare API token, terminal command or manual
repository setup is needed for this flow. If the deployment page reports that
authorization is unavailable, the site owner must activate the App first.

## One-time GitHub App activation for the site owner

The browser uses a same-origin Pages Function at `/deploy/auth`. The existing
Pages project, static directory and domain stay in place. GitHub App registration
and secret provisioning are operator tasks, not student steps.

- Register a GitHub App installable on other accounts. Set the callback URL to
  `https://ga8-solver.pages.dev/deploy/authorized` and enable **Request
  user authorization (OAuth) during installation**. Enable expiring user
  tokens. No webhooks or event subscriptions are needed.
- Grant repository **Repository creation, Contents, Workflows, Actions and
  Secrets** read/write and the mandatory Metadata read permission. Do not
  request Administration, organization or unrelated account permissions.
  The broker rejects all-repository installations. GitHub grants an App
  access to repositories it creates when installed with selected access.
  [GitHub App installation permissions](https://docs.github.com/en/apps/using-github-apps/reviewing-and-modifying-installed-github-apps)
- Supply `GA8_APP_SLUG` and `GA8_APP_CLIENT_ID` to the Pages Function. Supply
  `GA8_APP_CLIENT_SECRET` and `GA8_APP_PRIVATE_KEY` as encrypted runtime
  secrets. Use an unencrypted PKCS#8 PEM representation of the GitHub App
  signing key inside the secret binding. Do not commit either secret.
- The broker exchanges the one-use authorization code, checks the user and
  personal installation, creates a private repository, and requests an
  installation token restricted to its ID. It attempts to revoke the user
  grant after the exchange. The browser revokes the installation token after
  monitoring. Tokens are never persisted by the deployment page.
- Check `/deploy/auth` for a JSON response containing only the App slug and
  client ID. Test with a dedicated account and dummy keys before inviting
  students. A missing configuration returns HTTP 503. If the endpoint returns
  HTML, the Pages build did not pick up the Function.

The browser page uses locally served libsodium and libsodium-wrappers 0.9.0
for sealed boxes. After changing any Worker, its config or the preview
workflow, regenerate the public bundle with `python3 deploy/build_browser.py`.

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
