/**
 * GA8 Q9 — Cloudflare Worker Template (Sanitized)
 *
 * Routes:
 *   GET  /search?q=...            -> Search timestamped lecture clips in D1
 *   POST /ingest                  -> Batch insert clips (Bearer UPLOAD_KEY)
 *   GET  /<SKILL_PATH>/SKILL.md   -> Dynamic skill file with API_ORIGIN
 *
 * Required bindings / secrets (set via wrangler):
 *   D1 binding : DB
 *   Secret     : UPLOAD_KEY  (wrangler secret put UPLOAD_KEY)
 *   Var/Secret : SKILL_PATH  (e.g. a random UUID, no leading/trailing slash)
 *   Var        : API_ORIGIN  (optional, falls back to request origin)
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const json = (data, status = 200) =>
  Response.json(data, { status, headers: CORS });

const STOPWORDS = new Set([
  "to", "the", "for", "of", "and", "what", "how", "is",
  "do", "can", "we", "in", "on", "with", "an", "where",
]);

function skillMarkdown(origin) {
  return `# Find the relevant TDS lecture moment

Keep the student's question exactly as received. Pick two to four technical terms. Search the timestamped lecture transcripts.

\`\`\`bash
curl -fsS --max-time 12 -G '${origin}/search' --data-urlencode 'q=deploy cloud run'
\`\`\`

Replace the example query with the student's terms. Each result has video_id, title, start_sec and snippet. Read the snippets. Prefer a passage that explains the requested task over a passing mention.

If results are weak, retry with a shorter phrase, a synonym or the tool name. For example:

\`\`\`bash
curl -fsS --max-time 12 -G '${origin}/search' --data-urlencode 'q=gcloud deploy'
\`\`\`

Use at most three searches. Return up to five unique links, best match first. Format each as https://www.youtube.com/watch?v=VIDEO_ID&t=SECONDSs using the exact video_id and integer start_sec. Never invent a timestamp. If nothing matches, use an empty list.

Output only valid JSON. Escape quotes and newlines in the question. No Markdown or commentary.

{"question":"original question","links":["https://www.youtube.com/watch?v=ID&t=123s"]}
`;
}

async function ensureSchema(db) {
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS clips (video_id TEXT, title TEXT, start_sec INTEGER, snippet TEXT, PRIMARY KEY (video_id, start_sec))"
    )
    .run();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    // Dynamic SKILL.md endpoint
    const skillPath = (env.SKILL_PATH || "").replace(/^\/+|\/+$/g, "");
    if (skillPath && url.pathname === `/${skillPath}/SKILL.md`) {
      const origin = (env.API_ORIGIN || url.origin).replace(/\/+$/, "");
      return new Response(skillMarkdown(origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS },
      });
    }

    // Protected batch transcript ingest
    if (url.pathname === "/ingest") {
      if (
        request.method !== "POST" ||
        !env.UPLOAD_KEY ||
        request.headers.get("Authorization") !== `Bearer ${env.UPLOAD_KEY}`
      ) {
        return json({ error: "Forbidden" }, 403);
      }
      const rows = await request.json();
      if (!Array.isArray(rows) || rows.length > 90) {
        return json({ error: "Batch limit exceeded (max 90 rows)" }, 400);
      }
      await ensureSchema(env.DB);
      const stmt = env.DB.prepare(
        "INSERT OR REPLACE INTO clips VALUES (?, ?, ?, ?)"
      );
      await env.DB.batch(rows.map((r) => stmt.bind(r[0], r[1], r[2], r[3])));
      return json({ saved: rows.length });
    }

    // Public transcript search
    if (url.pathname === "/search") {
      const query = url.searchParams.get("q") || "";
      const terms = [
        ...new Set(
          (query.toLowerCase().match(/[a-z0-9]+/g) || []).filter(
            (v) => v.length > 1 && !STOPWORDS.has(v)
          )
        ),
      ].slice(0, 8);
      if (!terms.length) return json([]);

      const weight = terms
        .map(
          (_t, i) =>
            `(3*(instr(lower(title), ?${i + 1})>0) + (instr(lower(snippet), ?${i + 1})>0))`
        )
        .join("+");
      const sql = `SELECT video_id, title, start_sec, snippet, ${weight} AS score FROM clips WHERE score > 0 ORDER BY score DESC, start_sec LIMIT 35`;
      const { results } = await env.DB.prepare(sql).bind(...terms).all();

      const out = [];
      for (const row of results) {
        if (
          out.some(
            (r) =>
              r.video_id === row.video_id &&
              Math.abs(r.start_sec - row.start_sec) < 120
          )
        ) {
          continue;
        }
        const snippet = row.snippet;
        const first = terms
          .map((t) => snippet.toLowerCase().indexOf(t))
          .filter((i) => i >= 0);
        const start = Math.max(0, (first.length ? Math.min(...first) : 0) - 75);
        out.push({
          video_id: row.video_id,
          title: row.title,
          start_sec: row.start_sec,
          snippet: snippet.slice(start, start + 280),
        });
        if (out.length === 5) break;
      }
      return json(out);
    }

    return json({ ok: true, routes: ["/search?q=...", "/ingest", "/<SKILL_PATH>/SKILL.md"] });
  },
};
