# /// script
# requires-python = ">=3.10"
# dependencies = ["youtube-transcript-api>=1.2,<2", "requests>=2.32"]
# ///
"""Optional script to fetch any missing YouTube transcripts from catalog.json.

All personal endpoints and keys are read exclusively from environment variables:
  WORKER_URL  (optional if --fetch-only)
  UPLOAD_KEY  (optional if --fetch-only)
"""
import json
import os
import sys
import time
from pathlib import Path

from chunks import chunks

ROOT = Path(__file__).resolve().parent
TRANSCRIPTS = ROOT / "transcripts"
DONE = ROOT / ".uploaded"


def load_catalog():
    data = json.loads((ROOT / "catalog.json").read_text())
    titles = {}
    for title, ids in data["sources"].values():
        for vid in ids:
            titles.setdefault(vid, title.split(" • ")[0])
    for vid, label, _ in data["archive"]:
        titles[vid] = label.split(" | ")[-1]
    return titles


def fetch_video(vid, title, api, http):
    path = TRANSCRIPTS / f"{vid}.json"
    if path.exists():
        return json.loads(path.read_text())
    transcript = api.fetch(vid, languages=["en", "en-US", "en-GB", "en-IN"])
    segments = [[int(s.start), s.text] for s in transcript if s.text.strip()]
    if not segments:
        raise ValueError("empty transcript")
    try:
        meta = http.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"},
            timeout=12,
        )
        if meta.ok:
            title = meta.json()["title"]
    except (ValueError, OSError):
        pass
    doc = {"video_id": vid, "title": title, "segments": segments}
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False))
    tmp.replace(path)
    return doc


def upload_rows(http, base_url, key, rows):
    for i in range(0, len(rows), 80):
        batch = rows[i : i + 80]
        for attempt in range(3):
            res = http.post(
                f"{base_url}/ingest",
                json=batch,
                timeout=45,
                headers={"Authorization": f"Bearer {key}"},
            )
            if res.status_code < 500 and res.status_code != 429:
                break
            time.sleep(2**attempt)
        res.raise_for_status()
        if res.json().get("saved") != len(batch):
            raise RuntimeError("incomplete upload")


def main():
    fetch_only = "--fetch-only" in sys.argv
    titles = load_catalog()
    TRANSCRIPTS.mkdir(exist_ok=True)
    DONE.mkdir(exist_ok=True)
    pending = [vid for vid in titles if not (TRANSCRIPTS / f"{vid}.json").exists()]
    print(f"{len(titles)} videos in catalog, {len(pending)} not yet cached locally.", flush=True)
    if "--dry-run" in sys.argv:
        return

    base_url = os.environ.get("WORKER_URL", "").strip().rstrip("/")
    key = os.environ.get("UPLOAD_KEY", "").strip()
    if not fetch_only and (not base_url or not key):
        sys.exit("Set WORKER_URL and UPLOAD_KEY, or pass --fetch-only.")

    import requests
    from youtube_transcript_api import YouTubeTranscriptApi

    api = YouTubeTranscriptApi()
    http = requests.Session()
    missing = []
    for i, vid in enumerate(pending, 1):
        try:
            doc = fetch_video(vid, titles[vid], api, http)
        except Exception as err:
            reason = type(err).__name__
            print(f"{vid} {reason}", flush=True)
            missing.append((vid, reason))
            if reason in {"RequestBlocked", "IpBlocked", "TooManyRequests"}:
                print("Rate limited by YouTube. Re-run later to resume.")
                break
            continue
        if not fetch_only:
            rows = chunks(doc)
            if rows:
                upload_rows(http, base_url, key, rows)
                (DONE / vid).touch()
        print(f"{i}/{len(pending)} {vid} ok", flush=True)
        time.sleep(0.6)

    (ROOT / "unavailable.json").write_text(json.dumps(missing, indent=2))


if __name__ == "__main__":
    main()
