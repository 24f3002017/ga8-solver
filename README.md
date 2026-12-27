# GA8 Educational Helper Toolkit

Open-source, client-side educational toolkit for the IIT Madras Tools in Data Science (TDS) Graded Assignment 8.

## Contents

```text
ga8-solver/
├── README.md
├── .gitignore
├── public/
│   ├── index.html              # Static portal, loader and deploy guide
│   ├── privacy.html            # Privacy notice
│   ├── terms.html              # Terms of use
│   ├── favicon.svg             # Minimal SVG favicon
│   ├── _headers                # CORS headers for ga8-helper.js
│   └── ga8-helper.js           # Self-contained DevTools Console helper
├── q7/
│   ├── worker.mjs              # Merkle Vault Worker (SQLite Durable Object)
│   ├── wrangler.toml.example   # Placeholder config (no credentials)
│   ├── deploy.sh               # Copy config, prompt ATTEST_KEY, deploy
│   ├── README.md
│   └── test_q7.mjs
├── q8/
│   ├── worker.mjs              # Codebreaker Worker (Bulls and Cows solver)
│   ├── gen_table.mjs           # Regenerates the 14-entry turn-2 table
│   ├── wrangler.toml.example   # Placeholder config (no credentials)
│   ├── deploy.sh               # Copy config, prompt ATTEST_KEY, deploy
│   ├── README.md
│   └── test_q8.mjs
└── q10/
    ├── solve_q10.py            # 260-byte Astra PyTorch runner
    ├── GA8_Q10_Colab.ipynb     # Minimal free T4 GPU Colab notebook
    └── requirements.txt
```

## 1. Browser Console Helper (`public/ga8-helper.js`)

Open DevTools Console on `exam.sanand.workers.dev/tds-2026-09-ga8` and run:

```js
fetch("https://ga8-solver.pages.dev/ga8-helper.js").then(r => r.text()).then(eval);
```

Or paste the contents of `public/ga8-helper.js` directly into the console. When `public/` is hosted on Cloudflare Pages, `public/_headers` adds CORS headers for `GET` and `OPTIONS` on `/ga8-helper.js`.

Behavior:

- Zero-popup auto-fill: runs automatically on load, fills only empty eligible answer boxes with native value setters and bubbling `input`/`change` events, and never overwrites a non-empty answer unless you call `GA8Helper.runAll({ overwrite: true })`.
- Shows a dismissible bottom-right toast and prints a `Question | Status | Note` table with `console.table`. The optional panel opens only when you call `GA8Helper.openPanel()`.
- Maps Q1 to Q10 strictly to their own `#hq-*` `<details>` containers and answer controls. It never falls back to a wrapper or to controls outside the question's own section.
- Q4 fetches the live `/formal/` brief link with same-origin credentials and query parameters preserved. It fills the computed answer and notes when `model_url` is still missing. You can pass `GA8Helper.run(4, { briefText, model_url })` manually if the fetch is blocked.
- Q5 runs last. If all 8 receipt keys are already unlocked in the transcript, it parses and fills immediately with no chat turns. Otherwise it shows a one-line confirm bar in the toast (`Q5 ready (uses 6/12 Ask turns, no token input on page)` with `Solve Q5` and `Skip`), drives the live Q5 chat controls with the 6 SOP prompts, parses receipt lines, and fills the final JSON. No token input exists on the live page; a masked in-memory fallback bar appears only if a real token input is detected. Tokens are never stored or logged.
- Q6 verifies the ledger and HMAC proof with live Worker endpoints. Pass `GA8Helper.run(6, { workerUrl: "https://..." })`.
- Q7 (`#q-merkle-vault-server`) and Q8 (`#q-codebreaker-server`) are `input[type="url"]` fields, not JSON textareas. They report `needs_input` until you deploy your own Workers and pass `GA8Helper.run(7, { url: "https://..." })` or `GA8Helper.run(8, { url: "https://..." })`. Only the matching URL input is filled, using the native value setter with input/change events.
- When Q6–Q8 URLs are empty, the console helper offers a separate popup window at `https://ga8-solver.pages.dev/deploy/` so your GitHub token stays isolated from the signed-in exam page.
- Never clicks Check, Check all, Save, or Submit. It also never sends chat messages except the Q5 Ask button during a confirmed Q5 run. Keep the last check reserved for Save and review your answers before submitting.

## 2. Q6–Q8 Single-Token Browser Deployment (`public/deploy/`)

Open [ga8-solver.pages.dev/deploy/](https://ga8-solver.pages.dev/deploy/) (or let the console helper open it when Q6–Q8 URLs are missing). No GitHub App, Cloudflare API token, terminal command, or second GitHub token is required.

1. **Create a private GitHub repository** in your personal account (empty or with a README).
2. **Create one short-lived fine-grained GitHub token** at [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new):
   - **Repository access:** **Only select repositories** → pick only that new private repository.
   - **Repository permissions:** **Read and write** for **Actions**, **Contents**, **Secrets**, and **Workflows** (*Metadata: Read-only* is added automatically).
3. **Deploy:** Enter `owner/repo` (or the repository URL), paste your `github_pat_...` token, select Q6/Q7/Q8, enter your attestation keys, accept Cloudflare's preview terms, and click **Deploy selected Workers**.
4. **Claim & finish:** Keep the tab open while GitHub Actions deploys and verifies each Worker. Open the **Claim on Cloudflare** link within 60 minutes to keep the temporary account, then revoke your fine-grained GitHub token.

> **Why create the repo first?** GitHub does not let a single fine-grained token both create a new repository and restrict itself to that one repository (automatic creation requires **All repositories** access). Creating the empty private repository first keeps your token strictly limited to that single repository.

See [deploy/README.md](deploy/README.md) for full details, troubleshooting, and optional permanent-account deployment.

## 3. Q7 Merkle Vault Worker (`q7/`)

`q7/worker.mjs` implements RFC 6962 hashing, a SQLite-backed `MerkleLog` Durable Object, `/append`, `/proof`, `/reset`, `/attest`, and CORS headers. See `q7/README.md` for details.

```bash
cd q7
cp wrangler.toml.example wrangler.toml   # gitignored
npx wrangler secret put ATTEST_KEY       # hidden prompt; never commit the key
npx wrangler deploy
node test_q7.mjs
```

## 4. Q8 Codebreaker Worker (`q8/`)

`q8/worker.mjs` is a stateless Bulls and Cows solver with `/guess`, `/attest`, and CORS headers. It uses a 14-entry turn-2 lookup table generated by `q8/gen_table.mjs`. See `q8/README.md` for details.

```bash
cd q8
cp wrangler.toml.example wrangler.toml   # gitignored
npx wrangler secret put ATTEST_KEY       # hidden prompt; never commit the key
npx wrangler deploy
node test_q8.mjs
```

## 5. Q10 Quantized PyTorch Runner (`q10/solve_q10.py`)

The default `--arch astra` trains two quantized convolutions and a 48-feature dense head using teacher distillation, gradual quantization and discrete dense-weight refinement. Use `--arch all2_c4_s2` for the shared depthwise model with basin hopping.

```bash
cd q10
pip install -r requirements.txt
python3 solve_q10.py "<10_CHAR_STRING>" --device auto --out model.json
```

- Automatically selects `cuda`, then `mps`, then `cpu`.
- Downloads EMNIST Balanced once into `./data/`.
- Contains zero saved answers or pre-trained weights.
- For a free T4 GPU, open `q10/GA8_Q10_Colab.ipynb` in Google Colab.

> Note: `solve_q10.py` reconstructs the exact 260-byte `all2_c4_s2` architecture and `basin_hop` workflow from the workspace's model structure and training scripts (`design.py`, `refine.py`, `larger.py`, `tiniest-brain-starter.py`), as no standalone `all2_c4_s2` / `basin_hop` source script was present in `~/ga8/q10`.

## 6. Q9 Video Finder

Build and deploy your own unique Q9 skill and transcript server. Sharing a skill or URL with another student risks a score of 0.

## 7. Static Portal and Cloudflare Pages (`public/`)

Serve `public/` locally or deploy it to Cloudflare Pages with `public` as the output directory:

```bash
cd public
python3 -m http.server 8000
# Open http://localhost:8000/
```

`public/index.html` includes the loader, question coverage, Q7 and Q8 deployment steps, Q9 guidance, and links to `privacy.html` and `terms.html`.

## Privacy & Ethics

- 100% client-side: no backend server, no cookies, no analytics, no telemetry.
- Every student deploys their own Workers with their own ATTEST_KEY and other secrets. Never share keys, tokens, account IDs, or personal deployment URLs.
- No credentials included: all account IDs, API keys, upload tokens, personal Worker URLs, emails, and saved answers were excluded or stripped.
- No auto-submission: never clicks Check, Check all, Save, or Submit. Keep the last check reserved for Save.
- Local-only generated files such as `model.json`, `result.json`, `final*.json`, `submission*.json`, `q10/*.json`, `wrangler.toml`, `.wrangler/`, `.dev.vars`, and `.env*` are gitignored. Never commit secrets or personal configs.
