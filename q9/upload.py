#!/usr/bin/env python3
"""Upload the exported q9/transcripts/*.json dataset to your Cloudflare Worker.

Environment variables (required):
  WORKER_URL   e.g. https://ga8-q9-transcript-search.<subdomain>.workers.dev
  UPLOAD_KEY   Must match the Worker's UPLOAD_KEY secret.

Usage:
  WORKER_URL="https://..." UPLOAD_KEY="..." python3 upload.py
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from chunks import chunks

ROOT = Path(__file__).resolve().parent
TRANSCRIPTS = ROOT / "transcripts"
DONE = ROOT / ".uploaded"


def post_batch(url: str, key: str, batch: list) -> None:
    payload = json.dumps(batch, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/ingest",
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {key}",
        },
    )
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=45) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            if body.get("saved") != len(batch):
                raise RuntimeError(f"Incomplete batch saved: {body}")
            return
        except urllib.error.HTTPError as err:
            if err.code < 500 and err.code != 429:
                raise
            time.sleep(2**attempt)
        except OSError:
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def main():
    worker_url = os.environ.get("WORKER_URL", "").strip().rstrip("/")
    upload_key = os.environ.get("UPLOAD_KEY", "").strip()
    if "--dry-run" in sys.argv:
        files = sorted(TRANSCRIPTS.glob("*.json"))
        total_chunks = sum(len(chunks(json.loads(f.read_text()))) for f in files)
        print(f"Dry run: {len(files)} transcript files, {total_chunks} total chunks.")
        return
    if not worker_url or not upload_key:
        sys.exit("Error: set WORKER_URL and UPLOAD_KEY environment variables.")

    DONE.mkdir(exist_ok=True)
    files = sorted(TRANSCRIPTS.glob("*.json"))
    pending = [f for f in files if not (DONE / f.stem).exists()]
    print(f"Found {len(files)} transcripts, {len(pending)} pending upload.", flush=True)

    for idx, path in enumerate(pending, 1):
        doc = json.loads(path.read_text())
        rows = chunks(doc)
        if not rows:
            continue
        for i in range(0, len(rows), 80):
            post_batch(worker_url, upload_key, rows[i : i + 80])
        (DONE / path.stem).touch()
        if idx % 20 == 0 or idx == len(pending):
            print(f"  uploaded {idx}/{len(pending)} ({path.stem}: {len(rows)} chunks)", flush=True)

    print("Done. All transcripts indexed.")


if __name__ == "__main__":
    main()
