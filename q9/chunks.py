"""Chunk a timestamped transcript JSON into overlapping 75s windows (55s stride)."""
import json
import sys
from pathlib import Path


def chunks(doc):
    seg = doc["segments"]
    rows = []
    i = 0
    while i < len(seg):
        t = seg[i][0]
        end = i + 1
        while end < len(seg) and seg[end][0] < t + 75:
            end += 1
        text = " ".join(x[1] for x in seg[i:end])
        if text:
            rows.append([doc["video_id"], doc["title"], t, text])
        i += 1
        while i < end and seg[i][0] < t + 55:
            i += 1
    return rows


if __name__ == "__main__":
    for name in sys.argv[1:]:
        doc = json.loads(Path(name).read_text())
        if isinstance(doc, dict) and "segments" in doc:
            print(json.dumps(chunks(doc), separators=(",", ":")))
