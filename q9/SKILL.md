# Find the relevant TDS lecture moment

Keep the student's question exactly as received. Pick two to four technical terms. Search the timestamped lecture transcripts.

```bash
curl -fsS --max-time 12 -G 'API_ORIGIN/search' --data-urlencode 'q=deploy cloud run'
```

Replace the example query with the student's terms. Each result has video_id, title, start_sec and snippet. Read the snippets. Prefer a passage that explains the requested task over a passing mention.

If results are weak, retry with a shorter phrase, a synonym or the tool name. For example:

```bash
curl -fsS --max-time 12 -G 'API_ORIGIN/search' --data-urlencode 'q=gcloud deploy'
```

Use at most three searches. Return up to five unique links, best match first. Format each as https://www.youtube.com/watch?v=VIDEO_ID&t=SECONDSs using the exact video_id and integer start_sec. Never invent a timestamp. If nothing matches, use an empty list.

Output only valid JSON. Escape quotes and newlines in the question. No Markdown or commentary.

{"question":"original question","links":["https://www.youtube.com/watch?v=ID&t=123s"]}
