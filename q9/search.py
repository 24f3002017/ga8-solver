"""Search timestamped course transcripts locally with BM25 and title boosts."""
import json
import math
import re
from collections import Counter, defaultdict
from pathlib import Path


def tokens(text):
    terms = re.findall(r"[a-z0-9]+", text.lower())
    return [
        word.rstrip("s")
        for word in terms
        if len(word) > 1
        and word
        not in {
            "the", "in", "it", "to", "how", "is", "do", "of", "on", "for", "and",
            "me", "can", "you", "we", "are", "an", "where", "what", "that", "with",
        }
    ]


class Index:
    def __init__(self, folder):
        self.chunks = []
        self.postings = defaultdict(list)
        target = Path(folder)
        if (target / "transcripts").is_dir():
            target = target / "transcripts"
        for file in sorted(target.glob("*.json")):
            doc = json.loads(file.read_text())
            if not isinstance(doc, dict) or "segments" not in doc:
                continue
            segments = doc["segments"]
            start = 0
            while start < len(segments):
                t = segments[start][0]
                end = start
                while end < len(segments) and segments[end][0] < t + 65:
                    end += 1
                text = " ".join(row[1] for row in segments[start:end])
                counts = Counter(tokens(text))
                counts.update(tokens(doc["title"]) * 2)
                idx = len(self.chunks)
                self.chunks.append((doc["video_id"], doc["title"], t, text, sum(counts.values())))
                for term, freq in counts.items():
                    self.postings[term].append((idx, freq))
                start += 1
                while start < end and segments[start][0] < t + 35:
                    start += 1
        self.avg = sum(c[-1] for c in self.chunks) / max(1, len(self.chunks))

    def search(self, query):
        scores = defaultdict(float)
        terms = set(tokens(query))
        for term in terms:
            matches = self.postings.get(term, [])
            idf = math.log(1 + (len(self.chunks) - len(matches) + 0.5) / (len(matches) + 0.5))
            for idx, freq in matches:
                length = self.chunks[idx][-1]
                scores[idx] += idf * 2.2 * freq / (freq + 1.2 * (0.25 + 0.75 * length / self.avg))
        results = []
        for idx in sorted(scores, key=scores.get, reverse=True):
            video_id, title, start_sec, text, _ = self.chunks[idx]
            if any(r["video_id"] == video_id and abs(r["start_sec"] - start_sec) < 100 for r in results):
                continue
            words = text.split()
            match = next((i for i, w in enumerate(words) if set(tokens(w)) & terms), 0)
            snippet = " ".join(words[max(0, match - 6) : match + 32])
            results.append(dict(video_id=video_id, title=title, start_sec=start_sec, snippet=snippet))
            if len(results) == 5:
                break
        return results


if __name__ == "__main__":
    import sys

    index = Index(Path(__file__).parent)
    print(json.dumps(index.search(" ".join(sys.argv[1:])), indent=2))
