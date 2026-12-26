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
├── q9/
│   ├── transcripts/            # 357 timestamped lecture transcript JSON files
│   ├── catalog.json            # Public video catalog
│   ├── unavailable.json        # 20 unavailable / caption-disabled videos
│   ├── worker.mjs              # Sanitized Cloudflare Worker template
│   ├── wrangler.toml.example   # Placeholder config (no credentials/account IDs)
│   ├── chunks.py               # 75s/55s transcript chunker
│   ├── upload.py               # Batch uploader (env vars only)
│   ├── collect.py              # Optional transcript fetcher (env vars only)
│   ├── search.py               # Local BM25 search CLI
│   ├── app.py                  # Optional FastAPI reference
│   ├── SKILL.md                # Sanitized skill template
│   ├── deploy.sh               # 3-step deploy script
│   └── README.md
└── q10/
    ├── solve_q10.py            # <=260-byte all2_c4_s2 + basin_hop PyTorch runner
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
- Never clicks Check, Check all, Save, or Submit. It also never sends chat messages except the Q5 Ask button during a confirmed Q5 run. Keep the last check reserved for Save and review your answers before submitting.

## 2. Q7 Merkle Vault Worker (`q7/`)

`q7/worker.mjs` implements RFC 6962 hashing, a SQLite-backed `MerkleLog` Durable Object, `/append`, `/proof`, `/reset`, `/attest`, and CORS headers. See `q7/README.md` for details.

```bash
cd q7
cp wrangler.toml.example wrangler.toml   # gitignored
npx wrangler secret put ATTEST_KEY       # hidden prompt; never commit the key
npx wrangler deploy
node test_q7.mjs
```

## 3. Q8 Codebreaker Worker (`q8/`)

`q8/worker.mjs` is a stateless Bulls and Cows solver with `/guess`, `/attest`, and CORS headers. It uses a 14-entry turn-2 lookup table generated by `q8/gen_table.mjs`. See `q8/README.md` for details.

```bash
cd q8
cp wrangler.toml.example wrangler.toml   # gitignored
npx wrangler secret put ATTEST_KEY       # hidden prompt; never commit the key
npx wrangler deploy
node test_q8.mjs
```

## 4. Q10 Quantized PyTorch Runner (`q10/solve_q10.py`)

Trains a fresh 260-byte shared depthwise-separable CNN (`all2_c4_s2`, 15 layers, 129,984 MACs) using teacher distillation, progressive quantization locking, and `basin_hop` refinement (partial-unfreeze restarts + discrete coordinate search).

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

## 5. Q9 Starter Kit (`q9/`)

Includes all 357 pre-exported timestamped transcripts and a sanitized Cloudflare Worker template. See `q9/README.md` for full details:

```bash
cd q9
STEP=1 ./deploy.sh
npx wrangler d1 create ga8-q9-clips
# paste database_id into wrangler.toml
export UPLOAD_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
STEP=2 ./deploy.sh
export WORKER_URL="https://ga8-q9-transcript-search.<your-subdomain>.workers.dev"
STEP=3 ./deploy.sh
```

## 6. Static Portal and Cloudflare Pages (`public/`)

Serve `public/` locally or deploy it to Cloudflare Pages with `public` as the output directory:

```bash
cd public
python3 -m http.server 8000
# Open http://localhost:8000/
```

`public/index.html` includes the loader, question coverage, Q7/Q8/Q9 deploy steps, and links to `privacy.html` and `terms.html`.

## Privacy & Ethics

- 100% client-side: no backend server, no cookies, no analytics, no telemetry.
- Every student deploys their own Workers with their own ATTEST_KEY and other secrets. Never share keys, tokens, account IDs, or personal deployment URLs.
- No credentials included: all account IDs, API keys, upload tokens, personal Worker URLs, emails, and saved answers were excluded or stripped.
- No auto-submission: never clicks Check, Check all, Save, or Submit. Keep the last check reserved for Save.
- Local-only generated files such as `model.json`, `result.json`, `final*.json`, `submission*.json`, `q10/*.json`, `wrangler.toml`, `.wrangler/`, `.dev.vars`, and `.env*` are gitignored. Never commit secrets or personal configs.
