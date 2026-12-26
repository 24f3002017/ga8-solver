# GA8 Educational Helper Toolkit

Open-source, client-side educational toolkit for the IIT Madras Tools in Data Science (TDS) Graded Assignment 8.

## Contents

```text
ga8-solver/
├── README.md
├── public/
│   ├── index.html              # Utilitarian static portal
│   └── ga8-helper.js           # Self-contained DevTools Console helper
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

Open DevTools Console on `exam.sanand.workers.dev` and run:

```js
fetch("https://<your-host>/ga8-helper.js").then(r => r.text()).then(eval);
```

Or paste the contents of `public/ga8-helper.js` directly into the console.

- Renders a compact, draggable floating panel with individual **Copy JSON** buttons.
- Reads session parameters read-only from the DOM (never modifies inputs, never auto-clicks **Check** or **Save**).
- Implements browser/API solvers for Q3 (memo chain crawler), Q4 (pure-JS branch-and-bound night shift optimizer), Q6 (ledger + HMAC-SHA256 verifier), Q7 (Merkle audit-log proof builder/verifier), and Q8 (Bulls & Cows minimax solver).
- Includes clean manual hook stubs:
  - `window.GA8Helper.solveQ1(ctx)` -> `{ status: "manual_hook" }`
  - `window.GA8Helper.solveQ2(ctx)` -> `{ status: "manual_hook" }`
  - `window.GA8Helper.solveQ5(ctx)` -> `{ status: "manual_hook" }`

## 2. Q10 Quantized PyTorch Runner (`q10/solve_q10.py`)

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

## 3. Q9 Starter Kit (`q9/`)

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

## 4. Static Portal (`public/index.html`)

Serve `public/` locally or via any static host (GitHub Pages, Cloudflare Pages):

```bash
python3 -m http.server 8000
# Open http://localhost:8000/public/
```

## Privacy & Ethics

- **100% client-side**: No backend server, no cookies, no analytics, zero telemetry.
- **No credentials included**: All account IDs, API keys, upload tokens, personal Worker URLs, emails, and saved answers were excluded or stripped.
- **No auto-submission**: Never clicks Check, Save, or Submit on the exam page.
