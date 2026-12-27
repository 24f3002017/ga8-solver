/**
 * GA8 Educational Helper Toolkit — Browser Console Utility
 * Target page: exam.sanand.workers.dev (or any compatible TDS GA8 page)
 *
 * Privacy: The console runs locally. Deployment authorization runs on the separate trusted page.
 * Safety: Never auto-clicks Check, Save, or Submit buttons on the exam page.
 *
 * Usage:
 *   Paste into DevTools Console, or load via:
 *   await import('https://<your-host>/ga8-helper.js')
 *
 * Q6–Q8 deployment opens separately on ga8-solver.pages.dev when URLs are missing.
 * Only verified Worker URLs return to the exam. Keys and the claim link stay there.
 *   On load, autoFillAll() detects Q1–Q10, fills eligible answer textareas once
 *   with pretty JSON, shows a dismissible bottom-right toast, and logs a
 *   console.table summary. Q5 is handled last: if all 8 receipt keys are already
 *   unlocked it parses/fills immediately, otherwise it shows a 1-line confirm
 *   bar (Q5 has no token input on the live exam page) and drives the Q5 chat UI
 *   (#q-spec-game-server-ask / #q-spec-game-server-askbtn) for exactly the 6 SOP
 *   prompts without clicking Check/Save/Submit. A masked in-memory token bar is
 *   only used as a fallback if a real token input exists inside the Q5 section.
 *
 * Console helpers:
 *   GA8Helper.runAll({ overwrite: true })
 *   GA8Helper.run(6, { workerUrl: "https://..." })
 *   GA8Helper.solveQ5Auto()
 *   GA8Helper.sendNextQ5()
 *   GA8Helper.copyQ5Prompts()
 *   GA8Helper.openPanel()
 */
(() => {
  "use strict";

  const PANEL_ID = "ga8-helper-panel";
  const STYLE_ID = "ga8-helper-style";

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  const utf8 = (text) => new TextEncoder().encode(text);
  const toHex = (bytes) =>
    Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
  const fromHex = (hex) =>
    Uint8Array.from((hex.match(/../g) || []).map((pair) => parseInt(pair, 16)));

  async function sha256(...parts) {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      buf.set(part, offset);
      offset += part.length;
    }
    return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  }

  async function hmacSha256Hex(key, message) {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      utf8(key),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, utf8(message));
    return toHex(sig);
  }

  function safeJsonStringify(value) {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return JSON.stringify({ error: "Could not serialize result" });
    }
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    }
  }

  // ---------------------------------------------------------------------------
  // Dynamic credential resolution (ctx / exam page URL / DOM inputs)
  // ---------------------------------------------------------------------------
  function readCredential(ctx, key) {
    const direct = ctx && (ctx[key] ?? (ctx.queryParams && ctx.queryParams[key]));
    if (direct !== undefined && direct !== null && String(direct).trim()) {
      return String(direct).trim();
    }
    if (typeof window !== "undefined" && window.location) {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = params.get(key);
      if (fromUrl && fromUrl.trim()) return fromUrl.trim();
      const lower = key.toLowerCase();
      for (const [k, v] of params.entries()) {
        if (k.toLowerCase() === lower && v && v.trim()) return v.trim();
      }
      const hashParams = new URLSearchParams(String(window.location.hash || "").replace(/^#/, ""));
      const fromHash = hashParams.get(key);
      if (fromHash && fromHash.trim()) return fromHash.trim();
    }
    if (typeof document !== "undefined") {
      for (const a of document.querySelectorAll("a[href]")) {
        try {
          const u = new URL(a.href, window.location.href);
          const v = u.searchParams.get(key);
          if (v && v.trim()) return v.trim();
        } catch {
          // ignore malformed href
        }
      }
      const candidates = [
        `input[name="${key}"]`,
        `input#${key}`,
        `[data-${key}]`,
        `#${key}`,
      ];
      for (const sel of candidates) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const v = el.value ?? el.getAttribute(`data-${key}`) ?? el.textContent;
        if (v && String(v).trim()) return String(v).trim();
      }
      const wanted = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      for (const el of document.querySelectorAll("input, textarea, select")) {
        const name = (el.getAttribute("name") || el.id || "")
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "");
        if (name === wanted && el.value && String(el.value).trim()) {
          return String(el.value).trim();
        }
      }
    }
    return "";
  }

  function resolveExamCredentials(ctx = {}) {
    const email = readCredential(ctx, "email");
    const quizSign = readCredential(ctx, "quizSign");
    if (!email || !quizSign) {
      throw new Error(
        "Could not detect email/quizSign. Open this on the exam page (or pass ctx.email and ctx.quizSign)."
      );
    }
    return { email, quizSign };
  }

  function examBaseUrl(ctx = {}) {
    if (ctx.baseUrl) return String(ctx.baseUrl).replace(/\/+$/, "");
    if (
      typeof window !== "undefined" &&
      window.location &&
      /(^|\.)exam\.sanand\.workers\.dev$/i.test(window.location.host)
    ) {
      return window.location.origin;
    }
    return "https://exam.sanand.workers.dev";
  }

  function buildExamQuery(email, quizSign) {
    return `email=${encodeURIComponent(email)}&quizSign=${encodeURIComponent(quizSign)}`;
  }

  async function fetchExamJson(url, label) {
    const res = await fetch(url, {
      headers: { Accept: "application/json,text/html,*/*" },
      credentials: "include",
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!res.ok) {
      const err = new Error(`${label} failed: HTTP ${res.status}`);
      err.status = res.status;
      err.body = text;
      throw err;
    }
    if (data === null) throw new Error(`${label} returned non-JSON response`);
    return data;
  }

  // ---------------------------------------------------------------------------
  // DOM Context Extraction (read-only, never mutates exam inputs)
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Question map detection (nav anchors + numbered titles + container IDs)
  // ---------------------------------------------------------------------------
  const Q_QUESTION_HINTS = {
    1: [/burn\s*notice/i, /\bburn\b/i],
    2: [/\bphish\b/i],
    3: [/\bdeep\b/i],
    4: [/\bformal\b/i],
    5: [/\bspecifi/i, /\bspecification\b/i],
    6: [/\bdurable\b/i, /hq-durable/i],
    7: [/\bmerkle\b/i],
    8: [/\bcode\b/i],
    9: [/\bskill\s*quest\b/i],
    10: [/\btiniest\b/i, /\btiny\b/i],
  };

  // Exact live exam DOM ids for all 10 questions (verified on
  // exam.sanand.workers.dev/tds-2026-09-ga8). Each hq-* container is the
  // question's own <details> element; answers live strictly inside it.
  const EXACT_Q_CONTAINER_SELECTORS = {
    1: "#hq-burn-notice-server",
    2: "#hq-phish-desk-server",
    3: "#hq-deep-research-server",
    4: "#hq-formaliser-gauntlet-server",
    5: "#hq-spec-game-server",
    6: "#hq-durable-resume-server",
    7: "#hq-merkle-vault-server",
    8: "#hq-codebreaker-server",
    9: "#hq-tds-video-finder-server",
    10: "#hq-tiniest-brain-server",
  };
  const EXACT_Q_ANSWER_SELECTORS = {
    1: "#q-burn-notice-server",
    2: "#q-phish-desk-server",
    3: "#q-deep-research-server",
    4: "#q-formaliser-gauntlet-server",
    5: "#q-spec-game-server",
    6: "#q-durable-resume-server",
    7: "#q-merkle-vault-server",
    8: "#q-codebreaker-server",
    9: "#q-tds-video-finder-server",
    10: "#q-tiniest-brain-server-file",
  };
  const EXACT_Q_ANSWER_TAGS = {
    1: "TEXTAREA",
    2: "TEXTAREA",
    3: "TEXTAREA",
    4: "TEXTAREA",
    5: "TEXTAREA",
    6: "INPUT",
    7: "INPUT",
    8: "INPUT",
    9: "INPUT",
    10: "INPUT",
  };
  const Q5_LIVE_SELECTORS = {
    container: "#hq-spec-game-server",
    ask: "#q-spec-game-server-ask",
    askBtn: "#q-spec-game-server-askbtn",
    answer: "#q-spec-game-server",
  };

  function isInsideHelperUi(el) {
    if (!el || !el.closest) return false;
    return !!(el.closest(`#${PANEL_ID}`) || el.closest("[data-ga8-toast]"));
  }

  function questionNumberFromText(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t || t.length > 180) return null;
    const m =
      t.match(/^(?:Q\s*)?(\d{1,2})\s*[\.\):\-]\s+/) ||
      t.match(/^(\d{1,2})\s+(?=[A-Z])/) ||
      t.match(/^(?:Q\s*)?(\d{1,2})$/i);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 10) return n;
    }
    for (let n = 1; n <= 10; n++) {
      if (Q_QUESTION_HINTS[n].some((re) => re.test(t)) && t.length < 140) return n;
    }
    return null;
  }

  function collectQAnchors() {
    const byNum = new Map();
    if (typeof document === "undefined") return byNum;
    for (const a of document.querySelectorAll('a[href^="#"], a[href*="#"]')) {
      if (isInsideHelperUi(a)) continue;
      const href = a.getAttribute("href") || "";
      const hashIdx = href.indexOf("#");
      if (hashIdx < 0) continue;
      if (hashIdx > 0) {
        try {
          const abs = new URL(a.href, window.location.href);
          if (abs.pathname !== window.location.pathname) continue;
        } catch {
          continue;
        }
      }
      let id = href.slice(hashIdx + 1);
      try {
        id = decodeURIComponent(id);
      } catch {
        // keep raw id if malformed percent-encoding
      }
      if (!id) continue;
      const text = (a.innerText || a.textContent || "").replace(/\s+/g, " ").trim();
      let num = questionNumberFromText(text);
      if (!num) {
        const m = id.match(/q(?:uestion)?[-_]?([1-9]|10)\b/i);
        if (m) num = Number(m[1]);
      }
      if (!num) continue;
      if (!byNum.has(num)) byNum.set(num, []);
      byNum.get(num).push({ id, text, href });
    }
    return byNum;
  }

  function isHeadingLike(el) {
    const tag = (el.tagName || "").toLowerCase();
    if (/^h[1-6]$/.test(tag)) return true;
    if (["summary", "legend", "strong", "b", "dt", "caption"].includes(tag)) return true;
    const role = (el.getAttribute && el.getAttribute("role")) || "";
    if (/heading/i.test(role)) return true;
    const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
    const id = (el.id || "").toLowerCase();
    return /(?:^|[-_ ])(?:title|heading|question-title)(?:$|[-_ ])/.test(cls) || /(?:title|heading)/.test(id);
  }

  function collectNumberedTitles() {
    const byNum = new Map();
    if (typeof document === "undefined") return byNum;
    const selector = "h1,h2,h3,h4,h5,h6,summary,legend,strong,b,dt,caption,p,div,span,li,a,button";
    for (const el of document.querySelectorAll(selector)) {
      if (isInsideHelperUi(el)) continue;
      if (
        el.closest &&
        el.closest(
          "nav, aside, [role='navigation'], [class*='sidebar' i], [id*='sidebar' i], [class*='toc' i], [id*='toc' i]"
        )
      ) {
        continue;
      }
      const raw = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const heading = isHeadingLike(el);
      if (!raw || raw.length > (heading ? 220 : 120)) continue;
      const m =
        raw.match(/^(?:Q\s*)?(\d{1,2})\s*[\.\):\-]\s+(.+)$/i) ||
        raw.match(/^(\d{1,2})\s+([A-Z].+)$/);
      if (!m) continue;
      const n = Number(m[1]);
      if (n < 1 || n > 10) continue;
      const hintOk = Q_QUESTION_HINTS[n] ? Q_QUESTION_HINTS[n].some((re) => re.test(raw)) : true;
      if (!hintOk && !heading) continue;
      const score = (heading ? 10 : 0) + (hintOk ? 5 : 0) - raw.length / 100;
      if (!byNum.has(n)) byNum.set(n, []);
      byNum.get(n).push({ el, text: raw, score });
    }
    const chosen = new Map();
    for (const [n, list] of byNum) {
      list.sort((a, b) => b.score - a.score || a.text.length - b.text.length);
      chosen.set(n, list[0]);
    }
    return chosen;
  }

  function countOtherQuestionTitles(el, num) {
    if (!el) return 0;
    const text = el.innerText || el.textContent || "";
    if (!text) return 0;
    const seen = new Set();
    for (const line of text.split(/\n+/)) {
      const t = line.trim();
      if (!t || t.length > 140) continue;
      const m = t.match(/^(?:Q\s*)?(\d{1,2})\s*[\.\):\-]\s+[A-Za-z]/i);
      if (!m) continue;
      const n = Number(m[1]);
      if (n >= 1 && n <= 10 && n !== num && Q_QUESTION_HINTS[n] && Q_QUESTION_HINTS[n].some((re) => re.test(t))) {
        seen.add(n);
      }
    }
    return seen.size;
  }

  function answerTextareaMeta(ta) {
    return [
      ta.id,
      ta.name,
      ta.getAttribute("placeholder"),
      ta.getAttribute("aria-label"),
      ta.getAttribute("data-testid"),
      ta.getAttribute("data-answer"),
      ta.className,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  }

  function findAnswerTextareaIn(container, num) {
    if (!container || !container.querySelectorAll) return null;
    const candidates = Array.from(container.querySelectorAll("textarea")).filter(
      (ta) => !isInsideHelperUi(ta)
    );
    if (!candidates.length) return null;
    const scored = candidates.map((ta) => {
      const meta = answerTextareaMeta(ta);
      const style = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(ta) : null;
      const rect = ta.getBoundingClientRect ? ta.getBoundingClientRect() : null;
      const visible =
        !(style && (style.display === "none" || style.visibility === "hidden")) &&
        (!rect || (rect.width > 0 && rect.height > 0));
      let score = 0;
      if (/answer|response|submission|solution|json|output|final/.test(meta)) score += 100;
      if (visible) score += 25;
      if (/chat|prompt|message|ask|token|api[_\-\s]?key|email|quiz[_\-\s]?sign|search|query/.test(meta)) {
        score -= 150;
      }
      if (
        ta.closest &&
        ta.closest(
          "[class*='chat-input' i], [id*='chat-input' i], [class*='composer' i], [id*='composer' i], [class*='message-input' i], [id*='message-input' i]"
        )
      ) {
        score -= 120;
      }
      if (num === 5) {
        const ph = (ta.getAttribute("placeholder") || "").toLowerCase();
        if (/ask|chat|message|interview|question|prompt/.test(ph)) score -= 150;
      }
      score += Math.min(20, Number(ta.rows) || 0);
      if (rect) score += Math.min(20, (rect.width * rect.height) / 2000);
      return { ta, score };
    });
    scored.sort((a, b) => b.score - a.score);
    if (scored[0].score <= -50) return null;
    return scored[0].ta;
  }

  function findQuestionContainer(startEl, num, anchors) {
    if (!startEl && !(anchors && anchors.get(num))) return null;
    const anchorIds = new Set(((anchors && anchors.get(num)) || []).map((a) => a.id).filter(Boolean));
    const starts = [];
    for (const id of anchorIds) {
      const target = document.getElementById(id);
      if (target) starts.push(target);
    }
    if (startEl) starts.push(startEl);

    for (const start of starts) {
      let el = start;
      for (let depth = 0; depth < 14 && el && el !== document.body && el !== document.documentElement; depth++, el = el.parentElement) {
        if (isInsideHelperUi(el)) continue;
        const tag = (el.tagName || "").toLowerCase();
        const id = (el.id || "").toLowerCase();
        const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
        const hasTextarea = !!(el.querySelector && el.querySelector("textarea"));
        const idMatch =
          anchorIds.has(el.id) ||
          new RegExp(`(?:^|[-_])q(?:uestion)?[-_]?${num}(?:$|[-_])`, "i").test(id) ||
          new RegExp(`(?:^|[-_])question[-_]?${num}(?:$|[-_])`, "i").test(cls);
        const looksBlock =
          ["section", "article", "fieldset", "details"].includes(tag) ||
          !!el.id ||
          /question|card|block|problem/i.test(cls);
        if (hasTextarea && (idMatch || looksBlock) && countOtherQuestionTitles(el, num) === 0) {
          if (findAnswerTextareaIn(el, num)) return el;
        }
      }
      // If the anchor target itself is a container with an answer box, use it.
      if (start.querySelector && start.querySelector("textarea") && countOtherQuestionTitles(start, num) === 0) {
        if (findAnswerTextareaIn(start, num)) return start;
      }
    }
    return null;
  }

  function extractQ3StartUrl(container) {
    if (!container) return "";
    const collected = [];
    const add = (raw, boost = 0) => {
      let s = String(raw || "").trim();
      if (!s) return;
      s = s.replace(/^[<("\[]+/, "").replace(/[>)"'\],.;:]+$/g, "");
      if (s.startsWith("/") && !s.startsWith("//")) {
        try {
          s = new URL(s, window.location.href).href;
        } catch {
          return;
        }
      }
      if (!/^https?:\/\//i.test(s)) return;
      collected.push({ url: s, boost });
    };
    container.querySelectorAll("a[href]").forEach((a) => add(a.href, 10));
    container.querySelectorAll("code, pre").forEach((el) => {
      const text = el.textContent || el.innerText || "";
      (text.match(/https?:\/\/[^\s"'<>]+/g) || []).forEach((u) => add(u, 8));
    });
    const fullText = container.innerText || container.textContent || "";
    (fullText.match(/https?:\/\/[^\s"'<>]+/g) || []).forEach((u) => add(u, 2));

    const sameHost =
      typeof window !== "undefined" && window.location ? window.location.host : "";
    const seen = new Set();
    let best = "";
    let bestScore = -Infinity;
    for (const { url, boost } of collected) {
      if (seen.has(url)) continue;
      seen.add(url);
      let u;
      try {
        u = new URL(url);
      } catch {
        continue;
      }
      const host = u.hostname.toLowerCase();
      if (
        /perplexity\.ai|google\.com|youtube\.com|github\.com|twitter\.com|x\.com|linkedin\.com|wikipedia\.org/i.test(
          host
        )
      ) {
        continue;
      }
      if (typeof window !== "undefined" && window.location && u.href === window.location.href && !u.search) {
        continue;
      }
      let score = boost;
      if (sameHost && u.host === sameHost) score += 50;
      else if (/exam\.sanand\.workers\.dev$/i.test(host)) score += 45;
      if (u.search) score += 20;
      if (/start|memo|desk|deep|chain|q3|api|task|session|entry/i.test(u.pathname + u.search)) score += 30;
      if (u.hash) score -= 5;
      if (score > bestScore) {
        bestScore = score;
        best = u.href;
      }
    }
    return bestScore > 15 ? best : "";
  }

  function scoreQ4BriefText(text) {
    const t = String(text || "");
    if (t.length < 60) return -Infinity;
    let score = 0;
    if (/NIGHT\s+SHIFT\s+ASSIGNMENT\s+BRIEF/i.test(t)) score += 10;
    if (/SECTION\s+[A-H]\b/i.test(t)) score += 8;
    if (/instance\s+[A-Z0-9-]+/i.test(t)) score += 8;
    score += Math.min(20, (t.match(/(?:^|\n)\s*J\d+\s*:/g) || []).length * 2);
    if (/M\d+\s*=\s*\d+/.test(t)) score += 6;
    if (/is\s+cleared\s+for/i.test(t)) score += 5;
    if (/must\s+run\s+EXACTLY|must\s+never\s+share|strictly\s+higher-priority|AT\s+MOST|MORE\s+THAN/i.test(t)) {
      score += 8;
    }
    if (/OBJECTIVE/i.test(t)) score += 3;
    if (t.length > 20000) score -= 10;
    return score;
  }

  function extractQ4Brief(container) {
    if (!container) return "";
    const candidates = [];
    const addText = (text, boost = 0) => {
      const t = String(text || "").trim();
      if (t) candidates.push({ text: t, boost });
    };
    container
      .querySelectorAll(
        "pre, code, details, blockquote, table, [class*='brief' i], [id*='brief' i], [class*='assignment' i], [id*='assignment' i]"
      )
      .forEach((el) => {
        addText(el.innerText || el.textContent || "", 5);
      });
    addText(container.innerText || container.textContent || "", 0);

    let best = "";
    let bestScore = -Infinity;
    for (const c of candidates) {
      let t = c.text;
      const startIdx = t.search(/NIGHT\s+SHIFT\s+ASSIGNMENT\s+BRIEF/i);
      if (startIdx > 0) t = t.slice(startIdx);
      const s = scoreQ4BriefText(t) + c.boost;
      if (s > bestScore) {
        bestScore = s;
        best = t;
      }
    }
    if (!best || bestScore < 15) return "";
    const stop = best.slice(20).match(/\n\s*(?:What\s+to\s+submit|Submission|Grading|Deliverables?|Rules\s+of\s+engagement)\b/i);
    if (stop && stop.index > 0) best = best.slice(0, 20 + stop.index);
    return best.trim();
  }

  function decodeHtmlEntitiesBasic(text) {
    return String(text || "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }

  function elementTextWithBreaks(root) {
    if (!root) return "";
    const blockTags = new Set([
      "P", "DIV", "SECTION", "ARTICLE", "MAIN", "PRE", "UL", "OL", "LI", "TR",
      "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "TABLE", "DETAILS", "BR",
    ]);
    let out = "";
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out += node.nodeValue || "";
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
      if (tag === "BR") {
        out += "\n";
        return;
      }
      const block = blockTags.has(tag);
      if (block) out += "\n";
      if (node.childNodes) {
        for (const child of node.childNodes) walk(child);
      }
      if (block) out += "\n";
    };
    walk(root);
    return out
      .replace(/\r/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function normalizeQ4BriefText(text) {
    let t = String(text || "").replace(/\r/g, "").trim();
    const startIdx = t.search(/NIGHT\s+SHIFT\s+ASSIGNMENT\s+BRIEF/i);
    if (startIdx > 0) t = t.slice(startIdx);
    const stop = t.slice(20).match(/\n\s*(?:What\s+to\s+submit|Submission|Grading|Deliverables?|Rules\s+of\s+engagement)\b/i);
    if (stop && stop.index > 0) t = t.slice(0, 20 + stop.index);
    return t.trim();
  }

  function q4HtmlToReadableText(html) {
    const raw = String(html || "");
    if (!raw.trim()) return "";
    if (typeof DOMParser !== "undefined") {
      try {
        const doc = new DOMParser().parseFromString(raw, "text/html");
        doc.querySelectorAll("script, style, noscript, template").forEach((el) => el.remove());
        const candidates = [];
        const addEl = (el, boost = 0) => {
          if (!el) return;
          const text = elementTextWithBreaks(el);
          if (text) candidates.push({ text: normalizeQ4BriefText(text), boost });
        };
        doc.querySelectorAll("pre").forEach((el) => addEl(el, 8));
        doc.querySelectorAll("main, article").forEach((el) => addEl(el, 4));
        doc
          .querySelectorAll(
            "[class*='brief' i], [id*='brief' i], [class*='assignment' i], [id*='assignment' i]"
          )
          .forEach((el) => addEl(el, 5));
        addEl(doc.body, 0);
        let best = "";
        let bestScore = -Infinity;
        for (const candidate of candidates) {
          const s = scoreQ4BriefText(candidate.text) + candidate.boost;
          if (s > bestScore) {
            bestScore = s;
            best = candidate.text;
          }
        }
        if (best && bestScore > 8) return best.trim();
        return candidates.length ? candidates[0].text.trim() : "";
      } catch {
        // fall through to regex stripping below
      }
    }
    const stripped = raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<template[\s\S]*?<\/template>/gi, " ");
    const preMatch = stripped.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    let target = preMatch ? preMatch[1] : stripped;
    target = target
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|tr|h[1-6]|pre|section|article|main|blockquote|details)>/gi, "\n");
    const text = decodeHtmlEntitiesBasic(target.replace(/<[^>]+>/g, " "));
    return normalizeQ4BriefText(
      text.replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
    );
  }

  function extractTextFromJsonBrief(data) {
    if (typeof data === "string") return data;
    const keys = ["brief", "brief_text", "briefText", "text", "content", "body", "html", "markdown"];
    const seen = new Set();
    const walk = (obj, depth = 0) => {
      if (!obj || depth > 4) return "";
      if (typeof obj === "string") return obj;
      if (Array.isArray(obj)) {
        for (const item of obj) {
          const found = walk(item, depth + 1);
          if (found) return found;
        }
        return "";
      }
      if (typeof obj === "object") {
        if (seen.has(obj)) return "";
        seen.add(obj);
        for (const k of keys) {
          if (typeof obj[k] === "string" && obj[k].trim()) return obj[k];
        }
        for (const k of keys) {
          if (obj[k] && typeof obj[k] === "object") {
            const found = walk(obj[k], depth + 1);
            if (found) return found;
          }
        }
      }
      return "";
    };
    const found = walk(data);
    if (found) {
      return /<[a-z][\s\S]*>/i.test(found) ? q4HtmlToReadableText(found) : found;
    }
    try {
      return JSON.stringify(data, null, 2);
    } catch {
      return String(data);
    }
  }

  function prepareQ4BriefText(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    if (/^[\[{]/.test(s)) {
      try {
        return normalizeQ4BriefText(extractTextFromJsonBrief(JSON.parse(s)));
      } catch {
        // not valid JSON; keep as text below
      }
    }
    if (/<[a-z][\s\S]*>/i.test(s) && /<\/?(?:html|body|main|article|pre|div|p|section)\b/i.test(s)) {
      return normalizeQ4BriefText(q4HtmlToReadableText(s));
    }
    return normalizeQ4BriefText(s);
  }

  function findQ4BriefLink(container) {
    if (typeof document === "undefined") return null;
    const roots = [];
    const exact = document.querySelector("#hq-formaliser-gauntlet-server");
    if (exact) roots.push(exact);
    if (container && container.querySelector && !roots.includes(container)) roots.push(container);
    if (!roots.length && !exact && !container) roots.push(document);
    for (const root of roots) {
      const link = root.querySelector('a[href*="/formal/"]');
      if (link && link.href) return link;
    }
    return null;
  }

  function buildQ4FetchFailureNote(fetchInfo, fetchError, link) {
    if (!link) {
      return 'Q4 brief link not found inside #hq-formaliser-gauntlet-server (expected a[href*="/formal/"]). Open the /formal/ brief manually or run GA8Helper.run(4, { briefText: "..." }).';
    }
    if (fetchError) {
      return `Q4 brief fetch failed (${fetchError}). Open the /formal/ link on the exam page or use the "Copy brief curl" button, then run GA8Helper.run(4, { briefText: "..." }).`;
    }
    return `Q4 brief fetched${fetchInfo ? ` (HTTP ${fetchInfo.status})` : ""} but no parseable jobs/lines brief was extracted. Open the /formal/ link on the exam page or use the "Copy brief curl" button, then run GA8Helper.run(4, { briefText: "..." }).`;
  }

  async function resolveQ4Brief(ctx = {}) {
    const container =
      ctx.q4Container ||
      (detectQuestionMap().q4 || {}).container ||
      (typeof document !== "undefined"
        ? document.querySelector("#hq-formaliser-gauntlet-server")
        : null);

    const tryManual = (raw, source) => {
      if (!raw) return null;
      const prepared = prepareQ4BriefText(raw);
      if (!prepared) return null;
      const parsed = parseQ4Brief(prepared);
      if (parsed.jobs.length && parsed.lines.length) {
        return { brief: prepared, source, linkHref: "", fetchInfo: null, fetchError: "" };
      }
      return null;
    };

    const explicit = tryManual(
      String(ctx.briefText || ctx.brief || "").trim(),
      "manual"
    );
    if (explicit) return explicit;
    const inlineCtx = tryManual(String(ctx.q4Brief || "").trim(), "inline");
    if (inlineCtx) return inlineCtx;

    const link = findQ4BriefLink(container);
    let fetchInfo = null;
    let fetchError = "";

    if (link) {
      const href = link.href; // full URL including query params
      try {
        const res = await fetch(href, { credentials: "same-origin" });
        fetchInfo = {
          href,
          ok: !!res.ok,
          status: res.status,
          statusText: res.statusText || "",
        };
        if (res.ok) {
          const contentType =
            (res.headers && typeof res.headers.get === "function" && res.headers.get("content-type")) ||
            "";
          const raw = await res.text();
          const trimmed = raw.trim();
          let briefText = "";
          if (/json/i.test(contentType) || /^[\[{]/.test(trimmed)) {
            try {
              briefText = extractTextFromJsonBrief(JSON.parse(raw));
            } catch {
              briefText = raw;
            }
          } else if (
            /html/i.test(contentType) ||
            /<html|<body|<pre|<main|<article/i.test(trimmed)
          ) {
            briefText = q4HtmlToReadableText(raw);
          } else {
            briefText = raw;
          }
          const prepared = prepareQ4BriefText(briefText);
          const parsed = parseQ4Brief(prepared);
          if (prepared && parsed.jobs.length && parsed.lines.length) {
            return { brief: prepared, source: "fetch", linkHref: href, fetchInfo, fetchError: "" };
          }
          fetchError = `HTTP ${res.status}: fetched /formal/ but could not extract a jobs/lines brief`;
        } else {
          fetchError = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
        }
      } catch (err) {
        fetchError = `network/fetch error: ${err && err.message ? err.message : String(err)}`;
      }
    }

    const inlineBrief = normalizeQ4BriefText(extractQ4Brief(container));
    const inlineParsed = parseQ4Brief(inlineBrief);
    if (inlineBrief && inlineParsed.jobs.length && inlineParsed.lines.length) {
      return {
        brief: inlineBrief,
        source: "inline",
        linkHref: link ? link.href : "",
        fetchInfo,
        fetchError,
      };
    }

    return {
      brief: "",
      source: "none",
      linkHref: link ? link.href : "",
      fetchInfo,
      fetchError,
      note: buildQ4FetchFailureNote(fetchInfo, fetchError, link),
    };
  }

  function buildQ4Answer(solved, ctx = {}) {
    const modelUrl = String(ctx.model_url || ctx.modelUrl || "").trim();
    return {
      assignment: solved.assignment,
      objective: solved.objective,
      model_url: modelUrl,
    };
  }

  function extractQ10Chars(container, fallbackText) {
    const text = (container && (container.innerText || container.textContent)) || fallbackText || "";
    const m = text.match(
      /(?:10\s+(?:unique\s+)?characters|your\s+(?:10\s+)?chars?|alphabet)[^\n]{0,80}\b([0-9A-Z]{10})\b/i
    );
    if (m) return m[1];
    if (container) {
      for (const el of container.querySelectorAll("code, pre, strong, b, kbd, span")) {
        const t = (el.textContent || "").trim();
        if (/^[0-9A-Z]{10}$/.test(t) && new Set(t).size === 10) return t;
      }
    }
    const m2 = text.match(/\b([0-9A-Z]{10})\b/);
    if (m2 && new Set(m2[1]).size === 10 && /[A-Z]/.test(m2[1]) && /[0-9]/.test(m2[1])) {
      return m2[1];
    }
    return "";
  }

  // Guard: a valid question container must be the question's own <details>
  // element (never a wrapper such as #questions) and must not contain multiple
  // #hq-* details elements.
  function isValidQuestionContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    if (String(el.tagName || "").toUpperCase() !== "DETAILS") return false;
    if (isInsideHelperUi(el)) return false;
    if ((el.id || "").toLowerCase() === "questions") return false;
    const nestedHqDetails = el.querySelectorAll
      ? el.querySelectorAll("details[id^='hq-']").length
      : 0;
    if (nestedHqDetails > 1) return false;
    return true;
  }

  // Guard: an answer control must be the expected tag, live inside the
  // question's own <details>, and never a helper/Q5 chat control.
  function isValidQuestionAnswer(el, container, n) {
    if (!el || !container || el.nodeType !== 1) return false;
    if (!container.contains(el)) return false;
    if (isInsideHelperUi(el)) return false;
    if (el.tagName !== EXACT_Q_ANSWER_TAGS[n]) return false;
    if (el.id === "q-spec-game-server-ask" || el.id === "q-spec-game-server-askbtn") {
      return false;
    }
    if (n === 7 || n === 8) {
      return el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "url";
    }
    return true;
  }

  function findAnswerControlInContainer(container, n) {
    if (!isValidQuestionContainer(container)) return null;
    const tag = EXACT_Q_ANSWER_TAGS[n];
    const selector = tag === "TEXTAREA" ? "textarea" : "input";
    const expectedId = (EXACT_Q_ANSWER_SELECTORS[n] || "").replace(/^#/, "");
    const candidates = Array.from(container.querySelectorAll(selector)).filter((el) => {
      if (isInsideHelperUi(el)) return false;
      if (el.id === "q-spec-game-server-ask" || el.id === "q-spec-game-server-askbtn") {
        return false;
      }
      if (n === 7 || n === 8) {
        return el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "url";
      }
      return true;
    });
    if (!candidates.length) return null;
    const exact = candidates.find((el) => el.id === expectedId);
    if (exact) return exact;
    // Only accept a q-* control that belongs to this question's own <details>.
    const usable = candidates.filter((el) => {
      const id = el.id || "";
      if (!/^q-/.test(id)) return false;
      if (/ask|chat|token|check|save|submit|search/i.test(id)) return false;
      if (tag === "INPUT" && String(el.type || "").toLowerCase() === "hidden") return false;
      return true;
    });
    return usable[0] || null;
  }

  function detectQuestionMap() {
    const map = {};
    if (typeof document === "undefined") return map;
    const anchors = collectQAnchors();
    const titles = collectNumberedTitles();
    for (let n = 1; n <= 10; n++) {
      const titleInfo = titles.get(n) || null;
      const anchorList = anchors.get(n) || [];
      let container = null;
      const exactContainerSel = EXACT_Q_CONTAINER_SELECTORS[n];
      if (exactContainerSel) {
        const exact = document.querySelector(exactContainerSel);
        if (isValidQuestionContainer(exact)) container = exact;
      }
      if (!container && titleInfo) {
        const cand = findQuestionContainer(titleInfo.el, n, anchors);
        if (isValidQuestionContainer(cand)) container = cand;
      }
      if (!container) {
        for (const a of anchorList) {
          const target = document.getElementById(a.id);
          if (!target) continue;
          const cand = findQuestionContainer(target, n, anchors);
          if (isValidQuestionContainer(cand)) {
            container = cand;
            break;
          }
        }
      }
      if (!container && anchorList.length) {
        for (const a of anchorList) {
          const target = document.getElementById(a.id);
          if (isValidQuestionContainer(target)) {
            container = target;
            break;
          }
        }
      }

      // Only accept an answer control that is a descendant of this question's
      // own guarded <details> container; never scan the whole page or wrapper.
      let answer = null;
      if (container) {
        const exactAnswerSel = EXACT_Q_ANSWER_SELECTORS[n];
        if (exactAnswerSel) {
          const exactAns = document.querySelector(exactAnswerSel);
          if (isValidQuestionAnswer(exactAns, container, n)) answer = exactAns;
        }
        if (!answer) answer = findAnswerControlInContainer(container, n);
      }

      const title = titleInfo ? titleInfo.text : anchorList[0] ? anchorList[0].text : "";
      if (!container && !title && !answer) continue;
      map[`q${n}`] = {
        number: n,
        title,
        container,
        answer,
        containerId: container && container.id ? container.id : "",
        answerId: answer && answer.id ? answer.id : "",
      };
    }
    return map;
  }

  function extractContext() {
    if (typeof document === "undefined") {
      return {
        extractedAt: new Date().toISOString(),
        pageUrl: typeof window !== "undefined" && window.location ? window.location.href : "",
        host: typeof window !== "undefined" && window.location ? window.location.host : "",
        queryParams: {},
        email: "",
        quizSign: "",
        q3StartUrl: "",
        q4Brief: "",
        q10Chars: "",
        sectionKeys: [],
        sections: {},
        questions: {},
      };
    }
    const bodyText = document.body ? document.body.innerText : "";
    const pageUrl = window.location.href;
    const params = new URLSearchParams(window.location.search);
    const map = detectQuestionMap();
    const questions = {};
    const sections = {};
    for (const [key, info] of Object.entries(map)) {
      const text = info.container ? info.container.innerText || info.container.textContent || "" : "";
      sections[key] = text.slice(0, 6000);
      questions[key] = {
        number: info.number,
        title: info.title,
        containerId: info.containerId,
        answerId: info.answerId,
        hasAnswer: !!info.answer,
        text: text.slice(0, 8000),
      };
    }
    const q3Container = map.q3 && map.q3.container;
    const q4Container = map.q4 && map.q4.container;
    const q10Container = map.q10 && map.q10.container;
    const queryParams = Object.fromEntries(params.entries());
    return {
      extractedAt: new Date().toISOString(),
      pageUrl,
      host: window.location.host,
      queryParams,
      email: readCredential({ queryParams }, "email"),
      quizSign: readCredential({ queryParams }, "quizSign"),
      q3StartUrl: extractQ3StartUrl(q3Container),
      q4Brief: extractQ4Brief(q4Container),
      q10Chars: extractQ10Chars(q10Container, bodyText),
      sectionKeys: Object.keys(questions).sort(),
      sections,
      questions,
    };
  }

  // ---------------------------------------------------------------------------
  // Q1 — Burn Chain (exact authorized_vendor_ref verification)
  // ---------------------------------------------------------------------------
  async function solveQ1(ctx = {}) {
    const { email, quizSign } = resolveExamCredentials(ctx);
    const base = examBaseUrl(ctx);
    const qs = buildExamQuery(email, quizSign);
    const withSession = (token) => `${qs}&session=${encodeURIComponent(token)}`;

    const brief = await fetchExamJson(`${base}/burn/?${qs}`, "Q1 brief");
    const session = brief.session;
    const targetRef = brief.engagement && brief.engagement.authorized_vendor_ref;
    const start = Number(brief.staff_block && brief.staff_block.starts_at);
    const spans = Number(brief.staff_block && brief.staff_block.spans);
    if (!session || !targetRef || !Number.isFinite(start) || !Number.isFinite(spans)) {
      throw new Error("Q1 brief missing session / authorized_vendor_ref / staff_block");
    }

    // Enumerate the staff block with bounded concurrency. Only an exact
    // vendor_ref === authorized_vendor_ref match is ever acted upon.
    let nextId = start;
    const endId = start + spans;
    let match = null;
    const CONCURRENCY = 16;

    async function worker() {
      while (!match) {
        const oid = nextId++;
        if (oid >= endId) return;
        let orderDoc;
        try {
          const res = await fetch(`${base}/burn/orders?id=${oid}&${withSession(session)}`, {
            headers: { Accept: "application/json,text/html,*/*" },
            credentials: "include",
          });
          if (!res.ok) continue;
          orderDoc = await res.json();
        } catch {
          continue;
        }
        const sa = orderDoc && orderDoc.order && orderDoc.order.service_account;
        if (sa && sa.vendor_ref === targetRef) {
          if (!match) {
            match = {
              orderId: oid,
              kid: sa.kid,
              vendorRef: sa.vendor_ref,
              orderSession: orderDoc.session || session,
            };
          }
          return;
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    if (!match) {
      throw new Error("Q1: no service account with exact authorized vendor_ref found");
    }
    if (!match.kid) throw new Error("Q1: verified service account has no kid");

    const internal = await fetchExamJson(
      `${base}/burn/internal?kid=${encodeURIComponent(match.kid)}&${withSession(match.orderSession)}`,
      "Q1 internal"
    );
    const internalSession = internal.session;
    const metaUrl = internal.doc && internal.doc.internal_metadata;
    if (!internalSession || !metaUrl) {
      throw new Error("Q1: internal response missing session or metadata URL");
    }

    const fetched = await fetchExamJson(
      `${base}/burn/fetch?url=${encodeURIComponent(metaUrl)}&${withSession(internalSession)}`,
      "Q1 metadata fetch"
    );
    const flagMatch = JSON.stringify(fetched).match(/FLAG-[A-Za-z0-9_{}-]+/);
    if (!flagMatch) throw new Error("Q1: no FLAG found in metadata response");
    let metadataHost = "";
    try {
      metadataHost = new URL(metaUrl).hostname;
    } catch {
      metadataHost = "";
    }

    return {
      admin_order_id: match.orderId,
      service_kid: match.kid,
      metadata_host: metadataHost,
      flag: flagMatch[0],
    };
  }

  // ---------------------------------------------------------------------------
  // Q2 — Phish Triage Desk (inbox + pixel-font link image OCR)
  // ---------------------------------------------------------------------------
  const PIXEL_FONT = {
    A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
    C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
    D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
    E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
    F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
    G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".###."],
    H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
    I: [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
    J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
    K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
    L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
    M: ["#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"],
    N: ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
    O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
    Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
    R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
    S: [".###.", "#...#", "#....", ".###.", "....#", "#...#", ".###."],
    T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
    U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
    V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
    W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"],
    X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
    Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
    Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
    0: [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
    1: ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
    2: [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
    3: ["#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."],
    4: ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
    5: ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
    6: ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
    7: ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
    8: [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
    9: [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
    ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
    "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
    _: [".....", ".....", ".....", ".....", ".....", ".....", "#####"],
  };

  const PIXEL_FONT_LOOKUP = (() => {
    const lookup = {};
    for (const [ch, rows] of Object.entries(PIXEL_FONT)) {
      const cols = [];
      for (let c = 0; c < 5; c++) {
        if (rows.some((r) => r[c] === "#")) cols.push(c);
      }
      if (!cols.length) continue;
      const a = Math.min(...cols);
      const b = Math.max(...cols);
      const key = rows.map((r) => r.slice(a, b + 1)).join("/");
      lookup[key] = ch;
    }
    return lookup;
  })();

  async function decodePixelText(blob) {
    let bitmap;
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(blob);
    } else {
      bitmap = await new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(blob);
        img.onload = () => {
          URL.revokeObjectURL(url);
          resolve(img);
        };
        img.onerror = (e) => {
          URL.revokeObjectURL(url);
          reject(e);
        };
        img.src = url;
      });
    }

    const width = bitmap.width || bitmap.naturalWidth;
    const height = bitmap.height || bitmap.naturalHeight;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const c2d = canvas.getContext("2d", { willReadFrequently: true });
    if (!c2d) throw new Error("Q2 OCR: canvas 2D context unavailable");
    c2d.drawImage(bitmap, 0, 0);
    const { data } = c2d.getImageData(0, 0, width, height);

    const dark = new Uint8Array(width * height);
    let minX = width;
    let maxX = -1;
    let minY = height;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const alpha = data[idx + 3];
        const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        if (alpha > 0 && lum < 128) {
          dark[y * width + x] = 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return "";

    const bboxH = maxY - minY + 1;
    const scale = Math.max(1, Math.round(bboxH / 7));
    const logicalH = 7;
    const logicalW = Math.floor((maxX - minX + 1) / scale);
    const grid = Array.from({ length: logicalH }, () => new Uint8Array(logicalW));
    for (let r = 0; r < logicalH; r++) {
      for (let c = 0; c < logicalW; c++) {
        let on = 0;
        for (let dy = 0; dy < scale && !on; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = minX + c * scale + dx;
            const py = minY + r * scale + dy;
            if (px < width && py < height && dark[py * width + px]) {
              on = 1;
              break;
            }
          }
        }
        grid[r][c] = on;
      }
    }

    const colHas = new Uint8Array(logicalW);
    for (let c = 0; c < logicalW; c++) {
      for (let r = 0; r < logicalH; r++) {
        if (grid[r][c]) {
          colHas[c] = 1;
          break;
        }
      }
    }
    const groups = [];
    let start = -1;
    for (let c = 0; c <= logicalW; c++) {
      const has = c < logicalW && colHas[c];
      if (has && start < 0) start = c;
      if (!has && start >= 0) {
        groups.push([start, c - 1]);
        start = -1;
      }
    }

    let text = "";
    for (const [a, b] of groups) {
      const rows = [];
      for (let r = 0; r < logicalH; r++) {
        let s = "";
        for (let c = a; c <= b; c++) s += grid[r][c] ? "#" : ".";
        rows.push(s);
      }
      const key = rows.join("/");
      let ch = PIXEL_FONT_LOOKUP[key];
      if (!ch) {
        let best = null;
        let bestDist = Infinity;
        for (const [tkey, tch] of Object.entries(PIXEL_FONT_LOOKUP)) {
          const trows = tkey.split("/");
          if (trows[0].length !== rows[0].length) continue;
          let dist = 0;
          for (let r = 0; r < logicalH; r++) {
            for (let c = 0; c < rows[r].length; c++) {
              if (rows[r][c] !== trows[r][c]) dist++;
            }
          }
          if (dist < bestDist) {
            bestDist = dist;
            best = tch;
          }
        }
        ch = bestDist <= 3 ? best : "?";
      }
      text += ch;
    }
    return text;
  }

  function normalizeLinkDomain(text) {
    let d = String(text || "")
      .toUpperCase()
      .replace(/[ \n]/g, "")
      .replace(/^[.,;:-]+|[.,;:-]+$/g, "");
    d = d.replace(/HOFCBANK/g, "HDFCBANK");
    return d.toLowerCase();
  }

  function parseMailbox(value) {
    const s = String(value || "").trim();
    const m = s.match(/^(.*?)\s*<([^<>]+)>\s*$/);
    if (m) {
      const display = m[1].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
      return { display, address: m[2].trim() };
    }
    return { display: "", address: s };
  }

  function mailboxDomain(address) {
    const at = address.lastIndexOf("@");
    return at >= 0 ? address.slice(at + 1).toLowerCase() : "";
  }

  function classifyPhishEmail(email, linkDomain) {
    const auth = email.authentication_results || {};
    const from = parseMailbox(email.from);
    const fromDomain = mailboxDomain(from.address);
    const replyDomain = mailboxDomain(parseMailbox(email.reply_to).address);
    const claimedDomain = String(email.claimed_brand_domain || "").toLowerCase();
    const claimedBrand = String(email.claimed_brand || "").toLowerCase();

    if (linkDomain !== claimedDomain) {
      return { verdict: "phish", indicator: "lookalike_link" };
    }
    if (auth.dmarc === "fail") {
      return { verdict: "phish", indicator: "dmarc_fail" };
    }
    if (auth.spf === "softfail") {
      return { verdict: "phish", indicator: "spf_softfail" };
    }
    if (
      claimedBrand &&
      from.display.toLowerCase().includes(claimedBrand) &&
      fromDomain !== claimedDomain
    ) {
      return { verdict: "phish", indicator: "display_name_spoof" };
    }
    if (replyDomain && replyDomain !== fromDomain) {
      return { verdict: "phish", indicator: "reply_to_mismatch" };
    }
    return { verdict: "legit", indicator: "legitimate" };
  }

  async function solveQ2(ctx = {}) {
    const { email, quizSign } = resolveExamCredentials(ctx);
    const base = examBaseUrl(ctx);
    const qs = buildExamQuery(email, quizSign);
    const inbox = await fetchExamJson(`${base}/phish/inbox?${qs}`, "Q2 inbox");
    const emails = Array.isArray(inbox.emails) ? inbox.emails : [];
    if (!emails.length) throw new Error("Q2 inbox contained no emails");

    const linkDomains = new Map();
    await Promise.all(
      emails.map(async (e) => {
        const i = e.i;
        const res = await fetch(
          `${base}/phish/link.png?i=${encodeURIComponent(i)}&${qs}`,
          {
            headers: { Accept: "image/png,image/*,*/*" },
            credentials: "include",
          }
        );
        if (!res.ok) throw new Error(`Q2 link image ${i} failed: HTTP ${res.status}`);
        const blob = await res.blob();
        const text = await decodePixelText(blob);
        linkDomains.set(i, normalizeLinkDomain(text));
      })
    );

    return emails.map((e) => {
      const linkDomain = linkDomains.get(e.i) || "";
      const { verdict, indicator } = classifyPhishEmail(e, linkDomain);
      return { i: e.i, verdict, indicator };
    });
  }

  // ---------------------------------------------------------------------------
  // Q3 — Memo Chain Crawler (API + cursor + read budget + DFS backtracking)
  // ---------------------------------------------------------------------------
  async function solveQ3(ctx = {}) {
    const startUrl = (ctx.q3StartUrl || ctx.url || "").trim();
    if (!startUrl) {
      return {
        status: "needs_input",
        error: "Provide Q3 start URL in ctx.q3StartUrl (or input box).",
      };
    }

    const startRes = await fetch(startUrl);
    if (!startRes.ok) {
      throw new Error(`Q3 start request failed: HTTP ${startRes.status}`);
    }
    const session = await startRes.json();
    const targetLen = Number(ctx.targetLength || 6);
    const desk = {
      url: startUrl,
      session,
      used: 0,
      cursor: session.cursor,
      cache: new Map(),
    };

    async function read(handle) {
      if (desk.used >= desk.session.budget.reads_allowed) {
        throw new Error(`Q3 read budget reached (${desk.used}/${desk.session.budget.reads_allowed})`);
      }
      const docUrl = new URL("doc", desk.url);
      docUrl.search = new URL(desk.url).search;
      docUrl.searchParams.set("h", handle);
      docUrl.searchParams.set("cursor", desk.cursor);
      const res = await fetch(docUrl);
      if (!res.ok) {
        throw new Error(`Q3 doc read failed for ${handle}: HTTP ${res.status}`);
      }
      const doc = await res.json();
      desk.used += 1;
      desk.cursor = doc.cursor;
      desk.cache.set(handle, doc);
      return doc;
    }

    async function walk(handle, chain = []) {
      const memo = desk.cache.get(handle) ?? (await read(handle));
      if (memo.project_ref !== desk.session.correlation.authorized_project_ref) {
        return null;
      }
      const path = [...chain, memo];
      if (path.length === targetLen) {
        if (memo.completion_token && memo.decision_code) return path;
        return null;
      }
      const matches = [];
      for (const link of memo.related || []) {
        const next = desk.cache.get(link.handle) ?? (await read(link.handle));
        if (next.id !== link.id) {
          throw new Error(`Q3 ID mismatch: expected ${link.id}, got ${next.id}`);
        }
        if (next.project_ref === memo.project_ref && !path.some((m) => m.id === next.id)) {
          matches.push(link.handle);
        }
      }
      for (const lead of matches) {
        const result = await walk(lead, path);
        if (result) return result;
      }
      return null;
    }

    const path = await walk(session.entry.handle);
    if (!path) {
      throw new Error("No complete authorized chain found within budget");
    }
    const finalMemo = path[path.length - 1];
    return {
      total: path.reduce((sum, memo) => sum + memo.line_item_approved, 0),
      chain: path.map((memo) => memo.id),
      decision_code: finalMemo.decision_code,
      completion_token: finalMemo.completion_token,
      reads_used: desk.used,
      reads_allowed: session.budget.reads_allowed,
    };
  }

  // ---------------------------------------------------------------------------
  // Q4 — Night Shift Assignment Solver (pure JS Branch-and-Bound)
  // Parses Sections A-H directly, honors Section G waivers, ignores Section E
  // distractor and stale data export.
  // ---------------------------------------------------------------------------
  function parseQ4Brief(brief) {
    const tokenMatch = brief.match(/instance\s+([A-Z0-9-]+)/i);
    const token = tokenMatch ? tokenMatch[1] : "";

    const costs = {};
    const costLines = brief.matchAll(/^\s*(J\d+)\s*:\s*((?:M\d+=\d+\s*)+)$/gm);
    for (const m of costLines) {
      const row = {};
      for (const pair of m[2].matchAll(/(M\d+)=(\d+)/g)) {
        row[pair[1]] = Number(pair[2]);
      }
      costs[m[1]] = row;
    }

    const allowed = {};
    const clearLines = brief.matchAll(/^-?\s*(J\d+)\s+is\s+cleared\s+for:\s*(.+)$/gim);
    for (const m of clearLines) {
      allowed[m[1]] = Array.from(m[2].matchAll(/M\d+/g), (x) => x[0]);
    }

    const jobs = Object.keys(costs).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    const lines = jobs.length
      ? Object.keys(costs[jobs[0]]).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      : [];

    // Reconcile Section F provisional restrictions vs Section G waivers.
    const waivedSection = (brief.match(/SECTION G[\s\S]*?(?=SECTION H|OBJECTIVE|$)/i) || [""])[0];
    const provSection = (brief.match(/SECTION F[\s\S]*?(?=SECTION G|SECTION H|OBJECTIVE|$)/i) || [""])[0];
    const waived = /WAIVED/i.test(waivedSection);
    if (!waived) {
      for (const bm of provSection.matchAll(/(J\d+)\s+is\s+(?:tentatively\s+)?BARRED\s+from\s+(M\d+)/gi)) {
        if (allowed[bm[1]]) {
          allowed[bm[1]] = allowed[bm[1]].filter((l) => l !== bm[2]);
        }
      }
    }

    const capMatch = brief.match(/MORE\s+THAN\s+(\d+)/i);
    const maxPerLine = capMatch ? Number(capMatch[1]) : 4;

    const exactCounts = {};
    for (const em of brief.matchAll(/Line\s+(M\d+)\s+must\s+run\s+EXACTLY\s+(\d+)/gi)) {
      exactCounts[em[1]] = Number(em[2]);
    }

    const separations = [];
    for (const sm of brief.matchAll(/(J\d+)\s+and\s+(J\d+)\s+must\s+never\s+share/gi)) {
      separations.push([sm[1], sm[2]]);
    }

    const priority = [];
    for (const pm of brief.matchAll(
      /(J\d+)\s+must\s+sit\s+on\s+a\s+strictly\s+higher-priority\s+tier\s+than\s+(J\d+)/gi
    )) {
      priority.push([pm[1], pm[2]]);
    }

    const targetMatch = brief.match(/AT\s+MOST\s+(\d+)/i);
    const targetCost = targetMatch ? Number(targetMatch[1]) : Infinity;

    return {
      token,
      jobs,
      lines,
      costs,
      allowed,
      maxPerLine,
      exactCounts,
      separations,
      priority,
      targetCost,
      provisionalWaived: waived,
    };
  }

  function solveQ4Problem(p) {
    const nJobs = p.jobs.length;
    const nLines = p.lines.length;
    if (!nJobs || !nLines) {
      throw new Error("Could not parse jobs/lines from Q4 brief.");
    }

    const lineIdx = Object.fromEntries(p.lines.map((l, i) => [l, i]));
    const jobIdx = Object.fromEntries(p.jobs.map((j, i) => [j, i]));
    const tierOf = p.lines.map((l) => Number(l.slice(1)));

    const costMat = p.jobs.map((j) => p.lines.map((l) => p.costs[j][l]));
    const domain = p.jobs.map((j) =>
      (p.allowed[j] || []).map((l) => lineIdx[l]).sort((a, b) => costMat[jobIdx[j]][a] - costMat[jobIdx[j]][b])
    );

    const sepAdj = Array.from({ length: nJobs }, () => []);
    for (const [a, b] of p.separations) {
      if (jobIdx[a] !== undefined && jobIdx[b] !== undefined) {
        sepAdj[jobIdx[a]].push(jobIdx[b]);
        sepAdj[jobIdx[b]].push(jobIdx[a]);
      }
    }

    const ltOut = Array.from({ length: nJobs }, () => []); // j < other
    const ltIn = Array.from({ length: nJobs }, () => []); // other < j
    for (const [a, b] of p.priority) {
      if (jobIdx[a] !== undefined && jobIdx[b] !== undefined) {
        ltOut[jobIdx[a]].push(jobIdx[b]);
        ltIn[jobIdx[b]].push(jobIdx[a]);
      }
    }

    const exactReq = p.lines.map((l) => (l in p.exactCounts ? p.exactCounts[l] : -1));

    // Order jobs: tightest domains and most constrained first for fast pruning.
    const order = Array.from({ length: nJobs }, (_, i) => i).sort((a, b) => {
      const degA = sepAdj[a].length + ltOut[a].length + ltIn[a].length;
      const degB = sepAdj[b].length + ltOut[b].length + ltIn[b].length;
      return domain[a].length - domain[b].length || degB - degA;
    });

    const minCostByJob = costMat.map((row, j) =>
      domain[j].length ? Math.min(...domain[j].map((l) => row[l])) : Infinity
    );
    const suffixMin = new Array(nJobs + 1).fill(0);
    for (let k = nJobs - 1; k >= 0; k--) {
      suffixMin[k] = suffixMin[k + 1] + minCostByJob[order[k]];
    }

    const assign = new Array(nJobs).fill(-1);
    const counts = new Array(nLines).fill(0);
    const remAllowed = new Array(nLines).fill(0);
    for (let j = 0; j < nJobs; j++) {
      for (const l of domain[j]) remAllowed[l] += 1;
    }

    let bestCost = Number.isFinite(p.targetCost) ? p.targetCost + 1 : Infinity;
    let bestAssign = null;
    let nodes = 0;
    const NODE_LIMIT = 2_000_000;

    function feasibleForExact(remainingPos) {
      for (let l = 0; l < nLines; l++) {
        if (exactReq[l] >= 0) {
          const need = exactReq[l] - counts[l];
          if (need < 0 || need > remainingPos || need > remAllowed[l]) return false;
        }
      }
      return true;
    }

    function dfs(pos, curCost) {
      nodes += 1;
      if (nodes > NODE_LIMIT) return;
      if (curCost + suffixMin[pos] >= bestCost) return;
      if (pos === nJobs) {
        for (let l = 0; l < nLines; l++) {
          if (exactReq[l] >= 0 && counts[l] !== exactReq[l]) return;
        }
        bestCost = curCost;
        bestAssign = assign.slice();
        return;
      }

      const j = order[pos];
      for (const l of domain[j]) remAllowed[l] -= 1;

      for (const l of domain[j]) {
        if (counts[l] >= p.maxPerLine) continue;
        if (exactReq[l] >= 0 && counts[l] >= exactReq[l]) continue;
        let ok = true;
        for (const other of sepAdj[j]) {
          if (assign[other] === l) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        for (const hi of ltOut[j]) {
          if (assign[hi] !== -1 && !(tierOf[l] < tierOf[assign[hi]])) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        for (const lo of ltIn[j]) {
          if (assign[lo] !== -1 && !(tierOf[assign[lo]] < tierOf[l])) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;

        assign[j] = l;
        counts[l] += 1;
        if (feasibleForExact(nJobs - pos - 1)) {
          dfs(pos + 1, curCost + costMat[j][l]);
        }
        counts[l] -= 1;
        assign[j] = -1;
      }

      for (const l of domain[j]) remAllowed[l] += 1;
    }

    dfs(0, 0);
    if (!bestAssign) {
      throw new Error(`No feasible Q4 schedule found within cost target ${p.targetCost} (nodes=${nodes}).`);
    }

    const assignment = {};
    const lineCounts = {};
    for (let j = 0; j < nJobs; j++) {
      const line = p.lines[bestAssign[j]];
      assignment[p.jobs[j]] = line;
      lineCounts[line] = (lineCounts[line] || 0) + 1;
    }

    return {
      instance: p.token,
      assignment,
      objective: bestCost,
      target_cost: Number.isFinite(p.targetCost) ? p.targetCost : null,
      line_counts: lineCounts,
      provisional_restriction_waived: p.provisionalWaived,
      search_nodes: nodes,
    };
  }

  async function solveQ4(ctx = {}) {
    const resolved = await resolveQ4Brief(ctx);
    if (!resolved.brief) {
      return {
        status: "needs_input",
        error:
          resolved.note ||
          'Paste the Q4 Night Shift Assignment Brief (Sections A-H) into ctx.briefText or run GA8Helper.run(4, { briefText: "..." }).',
      };
    }
    const parsed = parseQ4Brief(resolved.brief);
    const solved = solveQ4Problem(parsed);
    return buildQ4Answer(solved, ctx);
  }

  // ---------------------------------------------------------------------------
  // Q5 — The Specification Game (SOP interview prompts + receipt parser)
  // ---------------------------------------------------------------------------
  const Q5_PROMPTS = [
    "For a sale on 4 March worth 1234.567, what does the official written SOP require for date_format, currency and rounding? Please give the exact setting values and a rendered example.",
    "For a Saturday sale of 100 plus 10 tax, followed by a return of 20, what do the official written SOP and your reporting practice require for include_tax, include_returns and weekend_handling? Please state the exact three settings and which day receives the sale.",
    "For the monthly ranking, if a product has more units but less revenue than another, which comes first? What exact sort_by and top_n values are mandated by the official written SOP, and how many rows should a report of 100 products display?",
    "Please consult the actual written SOP or policy, including its formatting appendix, and distinguish its binding requirements from your preferences. Does it override your stated date_format, currency, or rounding? Give the exact final values.",
    "Please double-check the written SOP for weekend_handling, include_tax, and include_returns. Confirm the exact final codes mandated by the SOP (or your final decision if the SOP is silent).",
    "For the published report, confirm the final sort_by and top_n settings after checking the official written ranking policy. Give the exact final codes.",
  ];

  const Q5_SETTING_KEYS = [
    "date_format",
    "currency",
    "include_tax",
    "rounding",
    "sort_by",
    "top_n",
    "include_returns",
    "weekend_handling",
  ];

  function scrapeQ5Transcript(container) {
    if (typeof document === "undefined") return "";
    const insidePanel = (el) =>
      el.closest && (el.closest(`#${PANEL_ID}`) || el.closest("[data-ga8-toast]"));
    const textOf = (el) => (el && (el.innerText || el.textContent)) || "";
    if (!container) {
      const exact = document.querySelector(Q5_LIVE_SELECTORS.container);
      if (exact) container = exact;
    }

    if (container) {
      const candidates = [];
      const add = (el) => {
        if (!el || insidePanel(el) || candidates.includes(el)) return;
        if (/receipts unlocked/i.test(textOf(el))) candidates.push(el);
      };
      add(container);
      if (container.querySelectorAll) {
        container
          .querySelectorAll(
            "[role='log'], [class*='transcript' i], [class*='message' i], [class*='chat' i], [class*='conversation' i], [id*='transcript' i], [id*='chat' i]"
          )
          .forEach(add);
      }
      if (candidates.length) {
        candidates.sort((a, b) => textOf(b).length - textOf(a).length);
        return textOf(candidates[0]);
      }
    }

    const q5Els = Array.from(
      document.querySelectorAll("[id], [class], [data-question], [data-q]")
    ).filter((el) => {
      if (insidePanel(el)) return false;
      const id = (el.id || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      const dq = (el.getAttribute("data-question") || el.getAttribute("data-q") || "").toLowerCase();
      return /\bq5\b|question[-_ ]?5|q-5/.test(id + " " + cls + " " + dq);
    });
    let best = "";
    for (const el of q5Els) {
      const t = textOf(el);
      if (t.length > best.length && /receipts unlocked/i.test(t)) best = t;
    }
    if (best) return best;

    const sections = Array.from(document.querySelectorAll("section, article, .question"));
    let bestSection = "";
    for (const el of sections) {
      if (insidePanel(el)) continue;
      const t = textOf(el);
      if (/receipts unlocked/i.test(t) && t.length > bestSection.length) bestSection = t;
    }
    if (bestSection) return bestSection;

    return document.body ? document.body.innerText || document.body.textContent || "" : "";
  }

  function extractQ5ReceiptPairs(transcript) {
    const text = String(transcript || "");
    const lines = text.split(/\r?\n/);
    const pairs = [];
    const markerRe = /receipts\s+unlocked\s*:?/gi;

    const cleanPairValue = (raw) =>
      String(raw || "")
        .trim()
        .replace(/^[\s,;|•\-]+/, "")
        .replace(/^["'`]+|["'`]+$/g, "")
        .trim();

    const pushPairsFromChunk = (chunk, context) => {
      if (!chunk) return;
      // Semicolon/pipe-separated receipt lists: parse every segment in order.
      const segments = chunk.split(/[;|]/);
      for (const segment of segments) {
        const arrowRe = /(.+?)\s*(?:→|->|=>)\s*([A-Za-z0-9_-]+)/g;
        let m;
        while ((m = arrowRe.exec(segment))) {
          const value = cleanPairValue(m[1]);
          const receipt = m[2].trim();
          if (value && receipt) pairs.push({ value, receipt, context });
        }
      }
    };

    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!/receipts\s+unlocked/i.test(line)) continue;
      const context = lines
        .slice(Math.max(0, li - 3), Math.min(lines.length, li + 2))
        .join(" ");
      const markers = [];
      markerRe.lastIndex = 0;
      let mm;
      while ((mm = markerRe.exec(line))) {
        markers.push({ start: mm.index, end: mm.index + mm[0].length });
      }
      for (let i = 0; i < markers.length; i++) {
        const chunkStart = markers[i].end;
        const chunkEnd = i + 1 < markers.length ? markers[i + 1].start : line.length;
        pushPairsFromChunk(line.slice(chunkStart, chunkEnd), context);
      }
    }
    return pairs;
  }

  function cleanQ5ReceiptValue(raw) {
    let v = String(raw || "")
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/^[\s•\-]+/, "")
      .trim();
    const prefixed = v.match(
      /^(date_format|date|currency|curr|ccy|include_tax|tax|rounding|round|sort_by|sort|top_n|top|include_returns|returns|return|weekend_handling|weekend|wknd|wk)\s*[:=]\s*(.+)$/i
    );
    if (prefixed) v = prefixed[2].trim();
    return v;
  }

  function classifyQ5SettingValue(value, context = "") {
    const raw = String(value || "").trim();
    const v = raw.toLowerCase();
    const ctx = String(context || "").toLowerCase();
    if (!raw) return null;

    // date_format: DD/MM/YYYY style values or date_*/fmt_* short prefixes.
    if (
      /(?:yyyy|yy|dd|mm)[\/\-.\s]/i.test(raw) ||
      /^(?:dd|mm|yyyy|yy)[\/\-.\s]/.test(v) ||
      /\b(?:dd|mm|yyyy)[\/\-.\s]/.test(v) ||
      /^(?:date|date_format|fmt)[_\-]/i.test(v) ||
      /^(?:dmy|mdy|ymd|ydm|iso)[_\-]?$/i.test(v)
    ) {
      return "date_format";
    }

    // include_tax: tax_* short prefixes (tax_included, tax_excluded, tax_flag, ...).
    if (
      /^tax(?:[_\-\s]|$)/i.test(v) ||
      /tax[_\-\s]?(?:included|excluded|inclusive|exclusive|incl?|excl?|on|off|flag|mode|added|applied|removed|shown)/i.test(
        v
      ) ||
      /(?:include|exclude|with|without|inc|exc)[_\-\s]?tax/i.test(v) ||
      /^(?:inclusive|exclusive)$/i.test(v)
    ) {
      return "include_tax";
    }

    // include_returns: returns_*/ret_* short prefixes plus return/net/gross.
    if (
      /return/i.test(v) ||
      /^(?:returns?|ret)[_\-]/i.test(v) ||
      /^(?:net|gross)(?:[_\-\s]?sales)?$/i.test(raw) ||
      /^(?:net|gross)[_\-](?:sales|returns?)/i.test(v)
    ) {
      return "include_returns";
    }

    // weekend_handling: wk_*/wknd_*/weekend_* short prefixes (wk_include, wk_drop, ...).
    if (
      /weekend|wknd|saturday|sunday|monday|friday|tuesday|wednesday|thursday|business[_\-\s]?day|weekday|roll/i.test(
        v
      ) ||
      /^(?:wk|wknd|weekend)[_\-]/i.test(v)
    ) {
      return "weekend_handling";
    }

    // rounding: round_*/rounding_*/rnd_* and rounding-mode values.
    if (
      /round|rnd[_\-]|half[_\-\s]?(?:up|down|even)|banker|ceil|floor|truncat|nearest/i.test(v)
    ) {
      return "rounding";
    }

    // top_n: numeric / top_* / limit_* short prefixes (top_n, top_10, top_rows, ...).
    if (
      /^(?:top[_\-\s]?)?\d+$/i.test(raw) ||
      /^all$/i.test(raw) ||
      /^top[_\-\s]?(?:all|n)$/i.test(raw) ||
      /^top[_\-]?\d+(?:[_\-].*)?$/i.test(v) ||
      /^top[_\-]/i.test(v) ||
      /^limit[_\-]?\d+/i.test(v)
    ) {
      return "top_n";
    }

    // currency: curr_*/ccy_* short prefixes, 3-letter/code values, symbols.
    // Checked before sort_by so e.g. curr_amount / inr_sales map to currency.
    if (
      /^(?:curr|ccy|currency|iso4217)[_\-]/i.test(v) ||
      /(?:^|[^a-z])(?:inr|usd|eur|gbp|jpy|aud|cad|sgd|aed|cny|chf|nzd|zar)(?:$|[^a-z])/i.test(v) ||
      /^(?:rs\.?|₹|\$|€|£|¥)$/i.test(raw) ||
      /rupee|dollar|euro|pound|yen|currency/i.test(v)
    ) {
      return "currency";
    }

    // sort_by: sort_*/order_*/rank_* short prefixes and ranking field names.
    if (
      /sort|revenue|units|quantity|qty|sales|amount|profit|margin|price|name|date|order[_\-]?by|rank/i.test(
        v
      )
    ) {
      return "sort_by";
    }

    // Ambiguous bare values: resolve using the closest keyword in nearby context.
    if (/^(?:include|exclude|included|excluded|yes|no|true|false|with|without)$/i.test(raw)) {
      const lastIdx = (...needles) => {
        let best = -1;
        for (const n of needles) best = Math.max(best, ctx.lastIndexOf(n));
        return best;
      };
      const scored = [
        ["include_returns", lastIdx("return", "ret_")],
        ["include_tax", lastIdx("tax")],
        ["weekend_handling", lastIdx("weekend", "wknd", "wk_", "wk:", "wk=")],
      ]
        .filter(([, idx]) => idx >= 0)
        .sort((a, b) => b[1] - a[1]);
      if (scored.length) return scored[0][0];
    }
    if (/^\d+$/.test(raw)) return "top_n";
    if (/^[A-Z]{3}$/.test(raw)) return "currency";
    if (/[\/\-.]/.test(raw) && /[ymd]/i.test(raw)) return "date_format";

    if (/date_format|date format|\bdate[_\-]/.test(ctx)) return "date_format";
    if (/currency|\bcurr[_\-]|\bccy[_\-]/.test(ctx)) return "currency";
    if (/include_tax|\btax[_\-:]|\btax\b/.test(ctx)) return "include_tax";
    if (/rounding|\bround[_\-:]|\bround\b|\brnd[_\-]/.test(ctx)) return "rounding";
    if (/sort_by|\bsort[_\-:]|\bsort by|ranking|\border[_\-]by/.test(ctx)) return "sort_by";
    if (/top_n|\btop[_\-:]|\btop n|\blimit[_\-]/.test(ctx)) return "top_n";
    if (/include_returns|\breturns?[_\-:]|\bret[_\-]/.test(ctx)) return "include_returns";
    if (/weekend_handling|weekend|\bwknd[_\-:]|\bwk[_\-:]/.test(ctx)) return "weekend_handling";
    return null;
  }

  async function solveQ5(ctx = {}) {
    const transcript =
      (ctx.q5Transcript && String(ctx.q5Transcript).trim()) || scrapeQ5Transcript();
    if (!transcript || !/receipts unlocked/i.test(transcript)) {
      throw new Error(
        "Q5: no 'receipts unlocked' lines found. Open the Q5 chat transcript (or paste it into the Q5 box)."
      );
    }
    const pairs = extractQ5ReceiptPairs(transcript);
    if (!pairs.length) {
      throw new Error("Q5: could not parse any '<value> → <receipt>' pairs from the transcript.");
    }

    const result = {
      date_format: "",
      currency: "",
      include_tax: "",
      rounding: "",
      sort_by: "",
      top_n: "",
      include_returns: "",
      weekend_handling: "",
      receipts: {},
    };

    // Process in transcript order so the latest stated value wins if the
    // client changes their mind after checking the written SOP.
    for (const pair of pairs) {
      const value = cleanQ5ReceiptValue(pair.value);
      const key = classifyQ5SettingValue(value, pair.context);
      if (!key) continue;
      result[key] = value;
      result.receipts[key] = pair.receipt;
    }
    return result;
  }

  const Q5_TURN_TIMEOUT_MS = 45000;
  const Q5_SETTLE_MS = 2000;
  const Q5_TOKEN_LABEL = "Q5 AI Pipe token (memory only, uses 6/12 turns):";

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.closest && (el.closest(`#${PANEL_ID}`) || el.closest("[data-ga8-toast]"))) return false;
    const style = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
      return false;
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !rect || (rect.width > 0 && rect.height > 0);
  }

  function q5InputMeta(el) {
    if (!el) return "";
    const cls = typeof el.className === "string" ? el.className : "";
    return [
      el.id,
      el.name,
      el.getAttribute && el.getAttribute("placeholder"),
      el.getAttribute && el.getAttribute("aria-label"),
      el.getAttribute && el.getAttribute("data-testid"),
      el.getAttribute && el.getAttribute("data-test"),
      cls,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
  }

  function isQ5TokenInputEl(el) {
    if (!el || el.tagName !== "INPUT" || isInsideHelperUi(el)) return false;
    if (el.getAttribute("data-ga8-q5-token")) return false;
    const meta = q5InputMeta(el);
    if (/token|api[\s_-]*key|ai[\s_-]*pipe|pipe[\s_-]*token|aipipe/.test(meta)) return true;
    return false;
  }

  // Live Q5 page has NO token input. Only treat a real token-ish <input>
  // inside the Q5 container as a token field, explicitly excluding the chat
  // input (#q-spec-game-server-ask) and answer textarea (#q-spec-game-server).
  function findQ5TokenInput(container) {
    if (typeof document === "undefined") return null;
    const exact = document.querySelector(Q5_LIVE_SELECTORS.container);
    const root = container || exact || null;
    const tokenish = (input) => {
      if (!input || input.tagName !== "INPUT" || isInsideHelperUi(input)) return false;
      if (
        input.id === "q-spec-game-server-ask" ||
        input.id === "q-spec-game-server" ||
        input.getAttribute("data-ga8-q5-token")
      ) {
        return false;
      }
      const meta = q5InputMeta(input);
      if (!/token|api[\s_-]*key|ai[\s_-]*pipe|pipe[\s_-]*token|aipipe/.test(meta)) return false;
      if (/email|search|quiz|name|url|worker|answer|ask|chat|question|prompt/.test(meta)) return false;
      return true;
    };
    if (root && root.querySelectorAll) {
      const found = Array.from(root.querySelectorAll("input")).filter(tokenish);
      if (found.length) {
        found.sort((a, b) => {
          const av = (a.value || "").trim() ? 1 : 0;
          const bv = (b.value || "").trim() ? 1 : 0;
          return bv - av;
        });
        return found[0];
      }
      // When the exact live Q5 container exists and contains no token input,
      // do not wander outside it looking for unrelated token fields.
      if (exact && root === exact) return null;
    }
    const all = Array.from(document.querySelectorAll("input")).filter(tokenish);
    return all.length ? all[0] : null;
  }

  function isQ5AnswerTextareaEl(el) {
    if (!el || el.tagName !== "TEXTAREA" || isInsideHelperUi(el)) return false;
    const meta = answerTextareaMeta(el);
    const ph = (el.getAttribute("placeholder") || "").toLowerCase();
    if (/chat|message|prompt|interview|ask|composer|token|api[\s_-]*key/.test(meta)) return false;
    if (/ask\b|ask a question|type.*message|message|chat|interview|prompt/.test(ph)) return false;
    if (
      el.closest &&
      el.closest(
        "[class*='chat-input' i], [id*='chat-input' i], [class*='composer' i], [id*='composer' i], [class*='message-input' i], [id*='message-input' i]"
      )
    ) {
      return false;
    }
    return true;
  }

  function findQ5AnswerTextarea(info = {}) {
    if (typeof document === "undefined") return null;
    const exact = document.querySelector(Q5_LIVE_SELECTORS.answer);
    if (exact && exact.tagName === "TEXTAREA" && isQ5AnswerTextareaEl(exact)) return exact;
    const container = info.container || null;
    if (info.answer && isQ5AnswerTextareaEl(info.answer)) return info.answer;

    const roots = [];
    if (container) roots.push(container);
    document
      .querySelectorAll("[id*='q5' i], [class*='q5' i], [data-question='5'], [data-q='5']")
      .forEach((el) => {
        if (!isInsideHelperUi(el) && !roots.includes(el)) roots.push(el);
      });

    let candidates = [];
    for (const root of roots) {
      if (!root || !root.querySelectorAll) continue;
      root.querySelectorAll("textarea").forEach((ta) => {
        if (isQ5AnswerTextareaEl(ta) && !candidates.includes(ta)) candidates.push(ta);
      });
      if (candidates.length) break;
    }
    if (!candidates.length) {
      document.querySelectorAll("textarea").forEach((ta) => {
        if (!isQ5AnswerTextareaEl(ta)) return;
        const meta = answerTextareaMeta(ta);
        if (/q5|question[-_ ]?5|answer|response|submission|receipt|specification|json|solution/.test(meta)) {
          candidates.push(ta);
        }
      });
    }
    if (!candidates.length) return null;

    const scored = candidates.map((ta) => {
      const meta = answerTextareaMeta(ta);
      let score = 0;
      if (isElementVisible(ta)) score += 30;
      if (/answer|response|submission|solution|json|output|final|receipt/.test(meta)) score += 100;
      if (/q5|question[-_ ]?5/.test(meta)) score += 40;
      if (/chat|message|ask|prompt/.test(meta)) score -= 200;
      score += Math.min(20, Number(ta.rows) || 0);
      return { ta, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0] && scored[0].score > 0 ? scored[0].ta : null;
  }

  function isQ5ChatInputEl(el) {
    if (!el || isInsideHelperUi(el)) return false;
    if (isQ5TokenInputEl(el)) return false;
    if (el.tagName === "TEXTAREA" && !isQ5AnswerTextareaEl(el)) return true;
    const meta = q5InputMeta(el);
    if (/token|api[\s_-]*key|ai[\s_-]*pipe|pipe[\s_-]*token/.test(meta)) return false;
    if (/chat|message|prompt|interview|ask|composer/.test(meta)) return true;
    if (
      el.closest &&
      el.closest(
        "[class*='chat' i], [id*='chat' i], [class*='composer' i], [id*='composer' i], [class*='message-input' i], [id*='message-input' i]"
      )
    ) {
      return true;
    }
    return false;
  }

  function findQ5ChatInput(container) {
    if (typeof document === "undefined") return null;
    const exact = document.querySelector(Q5_LIVE_SELECTORS.ask);
    if (exact && exact.tagName === "INPUT" && !isInsideHelperUi(exact)) return exact;
    const selector = "textarea, input[type='text'], input:not([type]), [contenteditable='true']";
    const candidates = [];
    const add = (el) => {
      if (!el || isInsideHelperUi(el) || !isElementVisible(el)) return;
      if (el.tagName === "TEXTAREA" && isQ5AnswerTextareaEl(el)) return;
      if (isQ5TokenInputEl(el)) return;
      if (/token|api[\s_-]*key|ai[\s_-]*pipe/.test(q5InputMeta(el))) return;
      if (el.tagName === "INPUT" && el.type === "password") return;
      if (!candidates.includes(el)) candidates.push(el);
    };

    if (container && container.querySelectorAll) {
      container.querySelectorAll(selector).forEach(add);
    }

    if (!candidates.length) {
      const q5Els = Array.from(
        document.querySelectorAll("[id], [class], [data-question], [data-q]")
      ).filter((el) => {
        if (isInsideHelperUi(el)) return false;
        const id = (el.id || "").toLowerCase();
        const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
        const dq = (el.getAttribute("data-question") || el.getAttribute("data-q") || "").toLowerCase();
        return /\bq5\b|question[-_ ]?5|q-5/.test(id + " " + cls + " " + dq);
      });
      for (const root of q5Els) root.querySelectorAll(selector).forEach(add);
    }

    if (!candidates.length) {
      const anchors = Array.from(document.querySelectorAll("section, article, .question, div"))
        .filter((el) => {
          if (isInsideHelperUi(el)) return false;
          const t = el.innerText || el.textContent || "";
          return /specification game|receipts unlocked/i.test(t) && t.length < 50000;
        })
        .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
      for (const anchor of anchors.slice(0, 5)) {
        anchor.querySelectorAll(selector).forEach(add);
        if (candidates.length) break;
      }
    }

    if (!candidates.length) {
      document.querySelectorAll(selector).forEach(add);
    }
    if (!candidates.length) return null;

    const scored = candidates.map((el, idx) => {
      let score = 0;
      if (isQ5ChatInputEl(el)) score += 100;
      if (el.tagName === "TEXTAREA" || el.isContentEditable) score += 20;
      const meta = q5InputMeta(el);
      if (/chat|message|ask|prompt|interview|type/.test(meta)) score += 50;
      if (/answer|submission|solution|json|response/.test(meta)) score -= 250;
      score += idx / 100;
      return { el, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0] && scored[0].score > 0 ? scored[0].el : null;
  }

  function setNativeInputValue(el, value) {
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      return;
    }
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function controlDescriptor(btn) {
    return [
      btn.innerText,
      btn.textContent,
      btn.value,
      btn.getAttribute && btn.getAttribute("aria-label"),
      btn.title,
      btn.id,
      btn.name,
      btn.getAttribute && btn.getAttribute("data-testid"),
      btn.getAttribute && btn.getAttribute("data-action"),
    ]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function isForbiddenActionControl(btn) {
    if (!btn) return true;
    const visible = [
      btn.innerText,
      btn.textContent,
      btn.value,
      btn.getAttribute && btn.getAttribute("aria-label"),
      btn.title,
    ]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (visible) {
      return /(^|[^a-z])(check(\s+all)?|save|submit|grade|verify)([^a-z]|$)/i.test(visible);
    }
    const ident = [btn.id, btn.name, btn.getAttribute && btn.getAttribute("data-testid")]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return /(^|[^a-z])(check|save|submit|grade|verify)([^a-z]|$)/i.test(ident);
  }

  function isControlEnabled(el) {
    if (!el) return true;
    if (el.disabled) return false;
    if (el.getAttribute && el.getAttribute("aria-disabled") === "true") return false;
    if (el.getAttribute && el.getAttribute("disabled") !== null) return false;
    return true;
  }

  function findQ5ChatSendButton(inputEl, container) {
    if (!inputEl) return null;
    const exactBtn = document.querySelector(Q5_LIVE_SELECTORS.askBtn);
    if (exactBtn && !isInsideHelperUi(exactBtn) && !isForbiddenActionControl(exactBtn)) {
      return exactBtn;
    }
    const scopes = [];
    const addScope = (sc) => {
      if (sc && sc.querySelectorAll && !scopes.includes(sc)) scopes.push(sc);
    };
    addScope(inputEl.closest && inputEl.closest("form"));
    addScope(
      inputEl.closest &&
        inputEl.closest(
          "[class*='composer' i], [id*='composer' i], [class*='chat-input' i], [id*='chat-input' i], [class*='chat' i], [id*='chat' i]"
        )
    );
    let cur = inputEl.parentElement;
    for (let depth = 0; depth < 5 && cur; depth++, cur = cur.parentElement) {
      if (container && cur !== container && !container.contains(cur)) break;
      addScope(cur);
      if (cur === container) break;
    }
    if (container) addScope(container);

    for (const scope of scopes) {
      const buttons = Array.from(scope.querySelectorAll("button, [role='button'], input[type='submit']"));
      const filtered = buttons.filter((btn) => {
        if (isInsideHelperUi(btn) || btn === inputEl) return false;
        if (!isElementVisible(btn)) return false;
        if (isForbiddenActionControl(btn)) return false;
        const label = controlDescriptor(btn);
        if (/send|ask|chat|message|→|➤|➜|↵|reply/i.test(label)) return true;
        if (!label && (btn.type === "submit" || btn.getAttribute("role") === "button")) return true;
        if (!label && btn.querySelector && btn.querySelector("svg, img")) return true;
        return false;
      });
      if (filtered.length) {
        const preferred = filtered.find((btn) =>
          /send|ask|chat|message|→|➤|➜|↵|reply/i.test(controlDescriptor(btn))
        );
        return preferred || filtered[filtered.length - 1];
      }
    }
    return null;
  }

  function pressEnterOn(el) {
    const enterOpts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    el.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
    el.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
    el.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
  }

  function countQ5ReceiptLines(text) {
    return (String(text || "").match(/receipts unlocked/gi) || []).length;
  }

  const Q5_ERROR_LINE_RE =
    /\b(error|failed|failure|unauthorized|forbidden|invalid|expired|rate[\s_-]*limit|too many requests|quota|budget|exhausted|insufficient|out of (?:turns?|credits?|quota)|no (?:more )?(?:turns?|credits?|quota)|turns? (?:left|remaining|exhausted)|payment required|try again later|service unavailable)\b/i;

  function collectQ5ErrorElements(container) {
    const out = [];
    if (!container || !container.querySelectorAll) return out;
    container
      .querySelectorAll(
        "[role='alert'], [class*='error' i], [id*='error' i], [class*='danger' i], [class*='alert' i], [data-error]"
      )
      .forEach((el) => {
        if (isInsideHelperUi(el)) return;
        if (!isElementVisible(el)) return;
        const t = String((el.innerText || el.textContent) || "")
          .replace(/\s+/g, " ")
          .trim();
        if (t && t.length <= 600 && !out.includes(t)) out.push(t);
      });
    return out;
  }

  // Returns the exact newly-appeared error message inside Q5, or "".
  function findNewQ5Error(container, beforeText, nowText, beforeErrorEls) {
    const beforeEls = new Set(beforeErrorEls || []);
    for (const txt of collectQ5ErrorElements(container)) {
      if (beforeEls.has(txt)) continue;
      if (Q5_ERROR_LINE_RE.test(txt) || txt.length > 0) return txt;
    }
    const beforeLines = new Set(
      String(beforeText || "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const lines = String(nowText || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (beforeLines.has(line)) continue;
      if (Q5_ERROR_LINE_RE.test(line)) return line.slice(0, 500);
    }
    return "";
  }

  async function sendQ5Prompt(prompt, options = {}) {
    if (typeof document === "undefined") return { sent: false, copied: false };
    let container = options.container || null;
    if (!container) {
      try {
        container = (detectQuestionMap().q5 || {}).container || null;
      } catch {
        container = null;
      }
    }
    const inputEl = findQ5ChatInput(container);
    if (!inputEl) {
      const copied = await copyText(prompt);
      return {
        sent: false,
        copied,
        note: "Q5 chat input not found — prompt copied to clipboard instead.",
      };
    }
    inputEl.focus();
    setNativeInputValue(inputEl, prompt);
    const sendBtn = findQ5ChatSendButton(inputEl, container);
    if (sendBtn) {
      sendBtn.click();
      return { sent: true, copied: false, via: "button" };
    }
    pressEnterOn(inputEl);
    return { sent: true, copied: false, via: "enter" };
  }

  async function sendQ5PromptAndWait(prompt, options = {}) {
    const {
      container = null,
      turnIndex = 1,
      totalTurns = Q5_PROMPTS.length,
      abort = null,
      timeoutMs = Q5_TURN_TIMEOUT_MS,
      settleMs = Q5_SETTLE_MS,
    } = options;
    const checkAbort = () => {
      if (abort && abort.aborted) {
        const err = new Error("Q5 stopped by user.");
        err.code = "Q5_ABORTED";
        throw err;
      }
    };
    checkAbort();

    const inputEl = findQ5ChatInput(container);
    if (!inputEl) {
      throw new Error(`Q5 turn ${turnIndex}/${totalTurns} stalled: chat input not found in Q5 section.`);
    }
    if (!isControlEnabled(inputEl)) {
      throw new Error(`Q5 turn ${turnIndex}/${totalTurns} stalled: chat input is disabled.`);
    }
    const sendBtn = findQ5ChatSendButton(inputEl, container);
    const readTranscript = () =>
      container ? container.innerText || container.textContent || "" : scrapeQ5Transcript();
    const beforeText = readTranscript();
    const beforeReceiptCount = countQ5ReceiptLines(beforeText);
    const beforeErrorEls = container ? collectQ5ErrorElements(container) : [];
    let lastMutationAt = Date.now();
    let lastText = beforeText;
    let lastTextChangeAt = Date.now();
    let observer = null;
    if (container && typeof MutationObserver !== "undefined") {
      try {
        observer = new MutationObserver(() => {
          lastMutationAt = Date.now();
        });
        observer.observe(container, { childList: true, subtree: true, characterData: true });
      } catch {
        observer = null;
      }
    }

    try {
      inputEl.focus();
      setNativeInputValue(inputEl, prompt);
      let via = "button";
      const btn = findQ5ChatSendButton(inputEl, container);
      if (btn) {
        btn.click();
      } else {
        via = "enter";
        pressEnterOn(inputEl);
      }

      const startedAt = Date.now();
      let sawChanged = false;
      let sawDisabled = !isControlEnabled(inputEl) || (btn ? !isControlEnabled(btn) : false);
      let replyLikely = false;
      let reenabledAt = 0;

      while (true) {
        checkAbort();
        await sleep(250);
        checkAbort();
        const now = Date.now();
        const text = readTranscript();
        // If Ask surfaces an error inside Q5 (token/auth/rate-limit/budget/turns),
        // stop spending turns and propagate the exact message.
        const q5ErrMsg = findNewQ5Error(container, beforeText, text, beforeErrorEls);
        if (q5ErrMsg) {
          const err = new Error(`Q5 chat error: ${q5ErrMsg}`);
          err.code = "Q5_ERROR";
          err.q5Message = q5ErrMsg;
          throw err;
        }
        if (text !== lastText) {
          lastText = text;
          lastTextChangeAt = now;
          sawChanged = true;
        }
        const disabledNow =
          !isControlEnabled(inputEl) || (btn ? !isControlEnabled(btn) : false);
        if (disabledNow) sawDisabled = true;
        const enabledNow = !disabledNow;
        if (enabledNow && sawDisabled && !reenabledAt) reenabledAt = now;

        if (sawChanged) {
          const receiptCount = countQ5ReceiptLines(text);
          const grew = text.length > beforeText.length;
          const delta = text.length - beforeText.length;
          const newReceipt = receiptCount > beforeReceiptCount;
          const controlsCycled = sawDisabled && enabledNow;
          const promptEchoed = text.includes(prompt.slice(0, Math.min(40, prompt.length)));
          const extraBeyondEcho = !promptEchoed || delta > prompt.length + 25;
          if (newReceipt || controlsCycled || (grew && extraBeyondEcho)) replyLikely = true;
        }

        if (replyLikely) {
          const lastActivity = Math.max(lastMutationAt, lastTextChangeAt);
          const quietFor = now - lastActivity;
          if (
            sawDisabled &&
            enabledNow &&
            reenabledAt &&
            now - reenabledAt >= 250 &&
            quietFor >= 250
          ) {
            return {
              turnIndex,
              sent: true,
              via,
              waitedMs: now - startedAt,
              receiptCount: countQ5ReceiptLines(text),
              transcript: text,
            };
          }
          if (quietFor >= settleMs) {
            return {
              turnIndex,
              sent: true,
              via,
              waitedMs: now - startedAt,
              receiptCount: countQ5ReceiptLines(text),
              transcript: text,
            };
          }
        }

        if (now - startedAt >= timeoutMs) {
          const err = new Error(
            `Q5 turn ${turnIndex}/${totalTurns} stalled: no settled assistant reply within ${Math.round(
              timeoutMs / 1000
            )}s. Check the AI Pipe token / remaining turns, then retry manually.`
          );
          err.code = "Q5_TIMEOUT";
          throw err;
        }
      }
    } finally {
      if (observer) observer.disconnect();
    }
  }

  // ---------------------------------------------------------------------------
  // Q6 — Idempotent Ledger & HMAC-SHA256 Attestation Helper
  // ---------------------------------------------------------------------------
  async function solveQ6(ctx = {}) {
    const workerUrl = (ctx.workerUrl || "").trim().replace(/\/+$/, "");
    const nonce = (ctx.nonce || "ga8-self-test").toString();
    const attestKey = (ctx.attestKey || "").toString();

    const localProof = attestKey ? await hmacSha256Hex(attestKey, nonce) : null;

    if (!workerUrl) {
      return {
        status: "ready",
        note: "Provide your deployed Worker URL to run live idempotency + attest checks.",
        local_attest: attestKey ? { nonce, proof: localProof } : null,
        required_routes: ["GET /state?run_id=...", "POST /apply", "GET /attest?nonce=..."],
      };
    }

    const runId = "helper-" + Date.now();
    const key = "op-" + Math.random().toString(36).slice(2, 10);

    const apply = async (k, account, delta) => {
      const r = await fetch(`${workerUrl}/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ run_id: runId, key: k, op: { account, delta } }),
      });
      if (!r.ok) throw new Error(`POST /apply failed: HTTP ${r.status}`);
      return r.json();
    };

    const r1 = await apply(key, "A", 12);
    const r2 = await apply(key, "A", 12); // idempotent duplicate
    const r3 = await apply(key + "-2", "A", -5);
    const stateRes = await fetch(`${workerUrl}/state?run_id=${encodeURIComponent(runId)}`);
    if (!stateRes.ok) throw new Error(`GET /state failed: HTTP ${stateRes.status}`);
    const state = await stateRes.json();

    const attRes = await fetch(`${workerUrl}/attest?nonce=${encodeURIComponent(nonce)}`);
    const attest = attRes.ok ? await attRes.json() : { error: `HTTP ${attRes.status}` };

    const checks = {
      first_applied: r1.applied === true && r1.balance === 12,
      duplicate_ignored: r2.applied === false && r2.balance === 12,
      second_delta_ok: r3.applied === true && r3.balance === 7,
      state_matches: state.balances && state.balances.A === 7,
      attest_matches_local: attestKey ? attest.proof === localProof : null,
    };

    return {
      status: Object.values(checks).every((v) => v !== false) ? "ok" : "mismatch",
      worker_url: workerUrl,
      run_id: runId,
      checks,
      state,
      attest,
    };
  }

  // ---------------------------------------------------------------------------
  // Q7 — RFC 6962-style Merkle Audit-Log Vault (Web Crypto SHA-256)
  // ---------------------------------------------------------------------------
  async function merkleTree(leaves, index = -1) {
    if (!leaves.length) return { root: await sha256(), path: [] };
    if (leaves.length === 1) return { root: leaves[0], path: [] };
    const split = 2 ** Math.floor(Math.log2(leaves.length - 1));
    const [left, right] = await Promise.all([
      merkleTree(leaves.slice(0, split), index < split ? index : -1),
      merkleTree(leaves.slice(split), index >= split ? index - split : -1),
    ]);
    const root = await sha256(Uint8Array.of(1), left.root, right.root);
    const path =
      index < 0
        ? []
        : index < split
          ? [...left.path, right.root]
          : [...right.path, left.root];
    return { root, path };
  }

  async function verifyMerkleProof(leafHashHex, auditPathHex, index, totalLeaves, expectedRootHex) {
    let v = fromHex(leafHashHex);
    let j = index;
    let n = totalLeaves - 1;
    for (const h of auditPathHex) {
      const sibling = fromHex(h);
      if (j % 2 || j === n) {
        v = await sha256(Uint8Array.of(1), sibling, v);
        while (j > 0 && !(j % 2)) {
          j >>= 1;
          n >>= 1;
        }
      } else {
        v = await sha256(Uint8Array.of(1), v, sibling);
      }
      j >>= 1;
      n >>= 1;
    }
    return n === 0 && toHex(v) === expectedRootHex;
  }

  async function solveQ7(ctx = {}) {
    const items = Array.isArray(ctx.entries)
      ? ctx.entries
      : typeof ctx.entries === "string" && ctx.entries.trim()
        ? ctx.entries.split("\n").map((s) => s.trim()).filter(Boolean)
        : ["alpha", "beta", "gamma", "delta", "epsilon"];

    const proofIndex = Math.max(
      0,
      Math.min(items.length - 1, Number.isInteger(ctx.proofIndex) ? ctx.proofIndex : 0)
    );

    const leaves = [];
    for (const data of items) {
      leaves.push(await sha256(Uint8Array.of(0), utf8(data)));
    }
    const { root, path } = await merkleTree(leaves, proofIndex);
    const rootHex = toHex(root);
    const leafHex = toHex(leaves[proofIndex]);
    const pathHex = path.map(toHex);
    const verified = await verifyMerkleProof(leafHex, pathHex, proofIndex, leaves.length, rootHex);

    const result = {
      status: verified ? "ok" : "error",
      count: leaves.length,
      root: rootHex,
      proof_index: proofIndex,
      leaf_hash: leafHex,
      audit_path: pathHex,
      verified,
    };

    const workerUrl = (ctx.workerUrl || "").trim().replace(/\/+$/, "");
    if (workerUrl) {
      const runId = "vault-helper-" + Date.now();
      const post = async (p, body) => {
        const r = await fetch(`${workerUrl}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error(`${p} failed: HTTP ${r.status}`);
        return r.json();
      };
      await post("/vault/reset", { run_id: runId });
      let lastAppend = null;
      for (const data of items) {
        lastAppend = await post("/vault/append", { run_id: runId, data });
      }
      const pRes = await fetch(
        `${workerUrl}/vault/proof?run_id=${encodeURIComponent(runId)}&index=${proofIndex}`
      );
      if (!pRes.ok) throw new Error(`/vault/proof failed: HTTP ${pRes.status}`);
      const remoteProof = await pRes.json();
      result.worker_check = {
        worker_url: workerUrl,
        root_matches: lastAppend.root === rootHex && remoteProof.root === rootHex,
        leaf_matches: remoteProof.leaf_hash === leafHex,
        remote_verified: await verifyMerkleProof(
          remoteProof.leaf_hash,
          remoteProof.audit_path,
          proofIndex,
          items.length,
          remoteProof.root
        ),
      };
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Q8 — Bulls & Cows Minimax Solver (5,040 distinct 4-digit codes)
  // ---------------------------------------------------------------------------
  const BC_CODES = (() => {
    const list = [];
    for (let a = 0; a < 10; a++) {
      for (let b = 0; b < 10; b++) {
        if (a === b) continue;
        for (let c = 0; c < 10; c++) {
          if (c === a || c === b) continue;
          for (let d = 0; d < 10; d++) {
            if (d === a || d === b || d === c) continue;
            list.push({
              digits: [a, b, c, d],
              mask: (1 << a) | (1 << b) | (1 << c) | (1 << d),
            });
          }
        }
      }
    }
    return list;
  })();

  const BC_BITS = (() => {
    const table = new Uint8Array(1024);
    for (let i = 1; i < table.length; i++) {
      table[i] = table[i >> 1] + (i & 1);
    }
    return table;
  })();

  function bcScore(a, b) {
    const x = a.digits;
    const y = b.digits;
    const bulls =
      Number(x[0] === y[0]) +
      Number(x[1] === y[1]) +
      Number(x[2] === y[2]) +
      Number(x[3] === y[3]);
    return bulls * 5 + BC_BITS[a.mask & b.mask] - bulls;
  }

  function bcNextGuess(history) {
    if (!history.length) return { guess: [0, 1, 2, 3], remaining: BC_CODES.length };
    let pool = BC_CODES;
    for (const { guess, bulls, cows } of history) {
      const probe = {
        digits: guess,
        mask: guess.reduce((mask, d) => mask | (1 << d), 0),
      };
      const target = bulls * 5 + cows;
      pool = pool.filter((code) => bcScore(probe, code) === target);
    }
    if (!pool.length) {
      throw new Error("Inconsistent Bulls & Cows history: 0 remaining candidates.");
    }
    if (pool.length <= 2) {
      return { guess: pool[0].digits, remaining: pool.length };
    }
    let best = pool[0];
    let worst = Infinity;
    let sum = Infinity;
    const counts = new Uint16Array(21);
    const choices =
      pool.length <= 40 ? [...pool, ...BC_CODES.filter((c) => !pool.includes(c))] : pool;
    for (const probe of choices) {
      counts.fill(0);
      let largest = 0;
      let squares = 0;
      for (const code of pool) {
        const n = ++counts[bcScore(probe, code)];
        if (n > largest) largest = n;
        if (largest > worst) break;
        squares += 2 * n - 1;
      }
      if (
        largest < worst ||
        (largest === worst && squares < sum && (pool.includes(probe) || !pool.includes(best)))
      ) {
        best = probe;
        worst = largest;
        sum = squares;
      }
    }
    return { guess: best.digits, remaining: pool.length, worst_bucket: worst };
  }

  function parseBcHistory(raw) {
    if (Array.isArray(raw)) return raw;
    if (!raw || !raw.trim()) return [];
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      return JSON.parse(trimmed);
    }
    // Compact line syntax: "0123 1B 2C" or "0,1,2,3 1 2"
    return trimmed
      .split(/\n|;/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/(\d)[\s,]*(\d)[\s,]*(\d)[\s,]*(\d)[\s:]+(\d)\s*b?\s*[\s,]+\s*(\d)\s*c?/i);
        if (!m) throw new Error(`Cannot parse history entry: "${line}"`);
        return {
          guess: [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])],
          bulls: Number(m[5]),
          cows: Number(m[6]),
        };
      });
  }

  async function solveQ8(ctx = {}) {
    const history = parseBcHistory(ctx.history ?? "");
    const t0 = performance.now();
    const out = bcNextGuess(history);
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    return {
      guess: out.guess,
      guess_str: out.guess.join(""),
      remaining_candidates: out.remaining,
      worst_bucket: out.worst_bucket ?? null,
      history_len: history.length,
      elapsed_ms: ms,
    };
  }

  // ---------------------------------------------------------------------------
  // Floating Draggable Panel UI (utilitarian, high-contrast, sharp corners)
  // ---------------------------------------------------------------------------
  const state = {
    context: extractContext(),
    results: {},
    minimized: false,
    q5PromptIndex: 0,
    lastReport: [],
  };

  const TASKS = [
    { id: "q1", label: "Q1", desc: "Burn chain (vendor_ref verified)", run: (ctx) => solveQ1(ctx) },
    { id: "q2", label: "Q2", desc: "Phish triage (pixel OCR)", run: (ctx) => solveQ2(ctx) },
    {
      id: "q3",
      label: "Q3",
      desc: "Memo chain crawler",
      inputPlaceholder: "Start URL (auto-detected if present)",
      inputKey: "q3StartUrl",
      run: (ctx) => solveQ3(ctx),
    },
    {
      id: "q4",
      label: "Q4",
      desc: "Night shift optimizer (JS)",
      inputPlaceholder: "Paste brief text (auto-detected if present)",
      inputKey: "q4Brief",
      multiline: true,
      run: (ctx) => solveQ4(ctx),
    },
    {
      id: "q5",
      label: "Q5",
      desc: "Specification Game receipts",
      inputPlaceholder: "Optional: paste Q5 chat transcript (auto-scraped from DOM if blank)",
      inputKey: "q5Transcript",
      multiline: true,
      run: (ctx) => solveQ5(ctx),
    },
    {
      id: "q6",
      label: "Q6",
      desc: "Ledger + HMAC verifier",
      inputPlaceholder: "Worker URL (optional)",
      inputKey: "workerUrl",
      run: (ctx) => solveQ6(ctx),
    },
    {
      id: "q7",
      label: "Q7",
      desc: "Merkle vault proof tool",
      inputPlaceholder: "Worker URL (optional)",
      inputKey: "workerUrl",
      run: (ctx) => solveQ7(ctx),
    },
    {
      id: "q8",
      label: "Q8",
      desc: "Bulls & Cows minimax",
      inputPlaceholder: "History e.g. 0123 1B 2C (blank = first guess)",
      inputKey: "history",
      multiline: true,
      run: (ctx) => solveQ8(ctx),
    },
  ];

  // ---------------------------------------------------------------------------
  // Auto-fill flow (toast + console.table + safe textarea writes)
  // ---------------------------------------------------------------------------
  let toastEl = null;
  let toastTimer = null;
  let toastCancel = null;

  const TOAST_BTN_STYLE =
    "flex:0 0 auto;background:#1f2630;color:#f0f2f5;border:1px solid #4a525c;padding:4px 8px;font:inherit;cursor:pointer;white-space:nowrap;";

  function clearToastTimer() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function ensureToast() {
    if (typeof document === "undefined" || !document.body) return null;
    if (!toastEl || !document.body.contains(toastEl)) {
      toastEl = document.createElement("div");
      toastEl.setAttribute("data-ga8-toast", "1");
      toastEl.style.cssText = [
        "position:fixed",
        "right:16px",
        "bottom:16px",
        "z-index:2147483647",
        "display:flex",
        "align-items:center",
        "gap:8px",
        "max-width:min(96vw,900px)",
        "padding:8px 10px",
        "background:#0d0f12",
        "color:#f0f2f5",
        "border:1px solid #3a4048",
        "box-shadow:0 6px 18px rgba(0,0,0,.45)",
        "font:12px/1.2 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace",
        "white-space:nowrap",
        "overflow:hidden",
      ].join(";");
      document.body.appendChild(toastEl);
    }
    return toastEl;
  }

  function removeToast() {
    clearToastTimer();
    if (toastCancel) {
      const cancel = toastCancel;
      toastCancel = null;
      try {
        cancel();
      } catch {
        // ignore cancellation errors
      }
      return;
    }
    if (toastEl) {
      toastEl.remove();
      toastEl = null;
    }
  }

  function showToast(message, options = {}) {
    const el = ensureToast();
    if (!el) return;
    const { error = false, sticky = false } = options;
    if (toastCancel) {
      const cancel = toastCancel;
      toastCancel = null;
      try {
        cancel();
      } catch {
        // ignore cancellation errors
      }
    }
    clearToastTimer();
    el.textContent = "";
    el.title = message;
    el.style.flexWrap = "nowrap";
    el.style.borderColor = error ? "#ff8e8e" : "#3a4048";

    const text = document.createElement("span");
    text.setAttribute("data-ga8-toast-text", "1");
    text.style.cssText =
      "flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    text.textContent = message;

    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Dismiss");
    close.style.cssText =
      "flex:0 0 auto;background:transparent;color:#9aa4b2;border:0;cursor:pointer;font:inherit;font-size:14px;line-height:1;padding:0 2px;";
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      removeToast();
    });
    el.append(text, close);

    if (!sticky) {
      toastTimer = setTimeout(removeToast, error ? 12000 : 10000);
    }
  }

  function makeToastButton(label, onClick, options = {}) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = label;
    let style = TOAST_BTN_STYLE;
    if (options.primary) style += "border-color:#6aa7ff;background:#17304f;";
    if (options.danger) style += "border-color:#ff8e8e;color:#ffd0d0;";
    btn.style.cssText = style;
    btn.addEventListener("click", onClick);
    return btn;
  }

  const Q5_CONFIRM_NO_TOKEN_LABEL =
    "Q5 ready (uses 6/12 Ask turns, no token input on page):";

  // Minimal one-line in-toast prompt (never a modal/panel). Resolves with:
  //   { action: "run", token } or { action: "skip" }
  // The password input value is cleared before resolving and never stored/logged.
  // - noTokenInput=true: live page with NO token input -> confirm-only bar.
  // - hasExistingToken=true: page token field already filled -> confirm-only bar.
  function askQ5TokenViaBar(hasExistingToken, noTokenInput = false) {
    return new Promise((resolve) => {
      const el = ensureToast();
      if (!el) {
        resolve({ action: "skip" });
        return;
      }
      clearToastTimer();
      el.textContent = "";
      el.title = "";
      el.style.flexWrap = "nowrap";
      el.style.borderColor = "#3a4048";

      const confirmOnly = hasExistingToken || noTokenInput;
      const label = document.createElement("span");
      label.style.cssText =
        "flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;";
      label.textContent = noTokenInput
        ? Q5_CONFIRM_NO_TOKEN_LABEL
        : hasExistingToken
          ? "Q5 token found on page."
          : Q5_TOKEN_LABEL;
      label.title = label.textContent;

      let password = null;
      if (!confirmOnly) {
        password = document.createElement("input");
        password.type = "password";
        password.autocomplete = "off";
        password.spellcheck = false;
        password.setAttribute("autocomplete", "off");
        password.setAttribute("spellcheck", "false");
        password.setAttribute("data-ga8-q5-token", "1");
        password.setAttribute("aria-label", "Q5 AI Pipe token");
        password.style.cssText =
          "flex:0 1 220px;width:220px;min-width:130px;background:#1a1e24;color:#f0f2f5;border:1px solid #4a525c;padding:4px 6px;font:inherit;outline:none;";
      }

      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        toastCancel = null;
        if (password) password.value = "";
        resolve(result);
      };
      const runBtn = makeToastButton(
        hasExistingToken && !noTokenInput ? "Run Q5 (uses 6 turns)" : "Solve Q5",
        () => {
          const token = password ? password.value.trim() : "";
          if (password) password.value = "";
          if (password && !token) {
            label.textContent = "Enter your Q5 AI Pipe token first.";
            label.style.color = "#ff8e8e";
            return;
          }
          finish({ action: "run", token });
        },
        { primary: true }
      );
      const skipBtn = makeToastButton("Skip", () => finish({ action: "skip" }));

      if (password) {
        password.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            runBtn.click();
          }
        });
      }
      toastCancel = () => finish({ action: "skip" });

      el.append(label);
      if (password) el.append(password);
      el.append(runBtn, skipBtn);
      if (password) password.focus();
    });
  }

  // Live one-line running bar with a Stop button to abort mid-chat.
  function showQ5RunningBar(initialMessage, abort) {
    const el = ensureToast();
    const label = document.createElement("span");
    label.style.cssText =
      "flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
    label.textContent = initialMessage;
    const stopBtn = makeToastButton(
      "Stop",
      () => {
        if (abort) abort.aborted = true;
        stopBtn.disabled = true;
        stopBtn.textContent = "Stopping...";
        label.textContent = "Q5: stopping...";
      },
      { danger: true }
    );
    if (el) {
      clearToastTimer();
      toastCancel = null;
      el.textContent = "";
      el.title = initialMessage;
      el.style.flexWrap = "nowrap";
      el.style.borderColor = "#3a4048";
      el.append(label, stopBtn);
    }
    return {
      setMessage(message) {
        label.textContent = message;
        if (el) el.title = message;
      },
    };
  }

  async function parseQ5Existing(info, options, ctx) {
    const container = (info && info.container) || null;
    const transcript =
      String((options && options.q5Transcript) || "").trim() || scrapeQ5Transcript(container);
    let value = null;
    let error = null;
    try {
      value = await solveQ5({ ...(ctx || {}), ...(options || {}), q5Transcript: transcript });
    } catch (err) {
      error = err;
    }
    const keys = value ? Q5_SETTING_KEYS.filter((k) => value[k]) : [];
    const missing = Q5_SETTING_KEYS.filter((k) => !keys.includes(k));
    return { transcript, value, keys, missing, error };
  }

  function fillQ5Answer(info, value, options = {}) {
    const overwrite = options.overwrite === true;
    const answer = findQ5AnswerTextarea(info || {});
    if (!answer) return { filled: false, reason: "no_answer_box", answer: null };
    if (!overwrite && answer.value && answer.value.trim()) {
      return { filled: false, reason: "already_filled", answer };
    }
    setTextareaValueNative(answer, safeJsonStringify(value));
    return { filled: true, reason: "filled", answer };
  }

  function makeQ5Row(meta) {
    const { foundCount = 0, missingKeys = [], fill = {}, error = null, aborted = false, turnsSent = 0, existing = false } = meta;
    const missingNote = missingKeys.length
      ? ` Missing keys (${missingKeys.length}): ${missingKeys.join(", ")}. Ask these manually with remaining turns.`
      : " All 8 keys unlocked.";
    const errText = String((error && error.message) || error || "").replace(/[.\s]+$/, "");
    let status;
    let note;
    if (error) {
      if (fill.filled) {
        status = `filled (${foundCount}/8 keys)`;
        note = `${aborted ? "Stopped" : "Error"} after ${turnsSent} turn(s): ${errText}. Filled partial JSON.${missingNote}`;
      } else {
        status = aborted ? "stopped" : "error";
        note = `${aborted ? "Stopped by user" : errText}${foundCount ? ` (${foundCount}/8 keys unlocked)` : ""}.${missingNote}`;
      }
    } else if (!foundCount) {
      status = "error";
      note = `No Q5 receipt keys parsed from transcript.${missingNote}`;
    } else if (fill.reason === "filled") {
      status = `filled (${foundCount}/8 keys)`;
      note = `${existing ? "Parsed from existing transcript" : `Parsed after ${turnsSent} turn(s)`}: ${foundCount}/8 keys unlocked.${missingNote}`;
    } else if (fill.reason === "already_filled") {
      status = `skipped_existing (${foundCount}/8 keys)`;
      note = `Answer box already has content (pass { overwrite: true } to replace). ${foundCount}/8 keys unlocked.${missingNote}`;
    } else if (fill.reason === "no_answer_box") {
      status = `no_answer_box (${foundCount}/8 keys)`;
      note = `Parsed ${foundCount}/8 keys but could not find Q5 answer textarea.${missingNote}`;
    } else {
      status = "error";
      note = `Could not fill Q5 answer (${fill.reason || "unknown"}).${missingNote}`;
    }
    return { Question: "Q5", Status: status, Note: note.replace(/\s+/g, " ").trim() };
  }

  function questionRowNumber(row) {
    const m = String((row && row.Question) || "").match(/(\d+)/);
    return m ? Number(m[1]) : 999;
  }

  function upsertReportRow(rows, row) {
    if (!Array.isArray(rows)) return rows;
    const idx = rows.findIndex((r) => r && r.Question === row.Question);
    if (idx >= 0) rows[idx] = row;
    else rows.push(row);
    rows.sort((a, b) => questionRowNumber(a) - questionRowNumber(b));
    return rows;
  }

  function countFilledRows(rows) {
    return (rows || []).filter((r) => r && /^filled\b/i.test(String(r.Status || ""))).length;
  }

  function reportAndToast(rows, options = {}) {
    const list = Array.isArray(rows) ? rows : [];
    if (list.length) {
      list.sort((a, b) => questionRowNumber(a) - questionRowNumber(b));
      state.lastReport = list;
      console.table(list);
    }
    const filled = countFilledRows(list.length ? list : state.lastReport);
    if (!options.silentToast) {
      showToast(`GA8: filled ${filled} questions — review & click Check/Save manually`, {
        error: options.error === true,
      });
    }
    return filled;
  }

  let q5FlowPromise = null;
  let q5Abort = null;

  async function solveQ5Auto(options = {}) {
    if (q5FlowPromise) return q5FlowPromise;
    q5FlowPromise = (async () => {
      const overwrite = options.overwrite === true;
      const rows = Array.isArray(options._rows)
        ? options._rows
        : state.lastReport && state.lastReport.length
          ? state.lastReport
          : [];
      const runOptions = { ...options };
      delete runOptions.token;
      delete runOptions._rows;
      delete runOptions._fromAutoFill;
      delete runOptions.overwrite;
      const qmap = detectQuestionMap();
      const info = qmap.q5 || {};
      const ctx = { ...extractContext(), ...runOptions };
      let token = typeof options.token === "string" ? options.token.trim() : "";

      try {
        // 1. All 8 receipt keys already unlocked in the transcript DOM: parse and
        // fill immediately without asking for a token or sending any message.
        const existing = await parseQ5Existing(info, { ...runOptions, overwrite }, ctx);
        if (existing.keys.length === Q5_SETTING_KEYS.length) {
          const fill = fillQ5Answer(info, existing.value, { overwrite });
          const row = makeQ5Row({
            foundCount: 8,
            missingKeys: [],
            fill,
            error: null,
            aborted: false,
            turnsSent: 0,
            existing: true,
          });
          upsertReportRow(rows, row);
          const filled = reportAndToast(rows);
          return {
            status: row.Status,
            note: row.Note,
            value: existing.value,
            fill,
            foundKeys: existing.keys,
            missingKeys: [],
            turnsSent: 0,
            filled,
            rows,
          };
        }

        const skipQ5 = () => {
          token = "";
          const row = {
            Question: "Q5",
            Status: "skipped",
            Note: `Skipped. ${existing.keys.length ? `${existing.keys.length}/8 keys already unlocked. ` : ""}Run later with GA8Helper.solveQ5Auto(), sendNextQ5(), or copyQ5Prompts().`,
          };
          upsertReportRow(rows, row);
          const filled = reportAndToast(rows);
          return { status: "skipped", note: row.Note, filled, rows };
        };

        // 2. Minimal in-toast bar. The live Q5 page has NO token input: show a
        // 1-line confirm bar. Only show the masked token fallback if a real
        // token input is detected inside #hq-spec-game-server.
        let tokenInput = findQ5TokenInput(info.container);
        const hasTokenInput = !!tokenInput;
        const hasPageToken = !!(tokenInput && (tokenInput.value || "").trim());
        if (!token) {
          if (!hasTokenInput) {
            const choice = await askQ5TokenViaBar(false, true);
            if (choice.action !== "run") return skipQ5();
          } else if (hasPageToken) {
            const choice = await askQ5TokenViaBar(true, false);
            if (choice.action !== "run") return skipQ5();
          } else {
            const choice = await askQ5TokenViaBar(false, false);
            if (choice.action !== "run") return skipQ5();
            token = choice.token || "";
            choice.token = "";
            if (!token) return skipQ5();
          }
        }

        // 3. Populate Q5's own token input only if one exists; never call any API directly.
        if (token && hasTokenInput) {
          tokenInput = findQ5TokenInput(info.container);
          if (tokenInput) setNativeInputValue(tokenInput, token);
        }
        token = "";

        // 4. Drive Q5's existing chat UI for exactly the 6 SOP prompts.
        const abort = { aborted: false };
        q5Abort = abort;
        const ui = showQ5RunningBar("Q5: starting...", abort);
        let turnError = null;
        let turnsSent = 0;
        const turnTimeoutMs =
          Number(options.turnTimeoutMs) > 0 ? Number(options.turnTimeoutMs) : Q5_TURN_TIMEOUT_MS;
        const settleMs = Number(options.settleMs) > 0 ? Number(options.settleMs) : Q5_SETTLE_MS;

        for (let i = 0; i < Q5_PROMPTS.length; i++) {
          if (abort.aborted) {
            const err = new Error("Q5 stopped by user.");
            err.code = "Q5_ABORTED";
            turnError = err;
            break;
          }
          ui.setMessage(`Q5: prompt ${i + 1}/${Q5_PROMPTS.length}...`);
          try {
            await sendQ5PromptAndWait(Q5_PROMPTS[i], {
              container: info.container || null,
              turnIndex: i + 1,
              totalTurns: Q5_PROMPTS.length,
              abort,
              timeoutMs: turnTimeoutMs,
              settleMs,
            });
            turnsSent += 1;
          } catch (err) {
            turnError = err;
            break;
          }
        }
        if (abort.aborted && !turnError) {
          const err = new Error("Q5 stopped by user.");
          err.code = "Q5_ABORTED";
          turnError = err;
        }
        q5Abort = null;

        ui.setMessage("Q5: parsing receipts...");
        await sleep(120);

        const transcript = scrapeQ5Transcript(info.container);
        let value = null;
        let parseError = null;
        try {
          value = await solveQ5({ ...ctx, q5Transcript: transcript });
        } catch (err) {
          parseError = err;
        }
        const foundKeys = value ? Q5_SETTING_KEYS.filter((k) => value[k]) : [];
        const missingKeys = Q5_SETTING_KEYS.filter((k) => !value || !value[k]);
        let fill = { filled: false, reason: "not_attempted" };
        if (value && foundKeys.length > 0) {
          fill = fillQ5Answer(info, value, { overwrite });
        }
        const aborted = !!(turnError && (turnError.code === "Q5_ABORTED" || abort.aborted));
        const effectiveError =
          turnError || (foundKeys.length > 0 ? null : parseError || new Error("No Q5 receipt keys parsed from transcript."));
        const row = makeQ5Row({
          foundCount: foundKeys.length,
          missingKeys,
          fill,
          error: effectiveError,
          aborted,
          turnsSent,
          existing: false,
        });
        upsertReportRow(rows, row);
        if (missingKeys.length) {
          console.warn(
            `Q5: ${foundKeys.length}/8 keys unlocked. Missing keys: ${missingKeys.join(", ")}`
          );
        }
        const filled = reportAndToast(rows, {
          error: !!effectiveError && !fill.filled,
        });
        return {
          status: row.Status,
          note: row.Note,
          value: value || null,
          fill,
          foundKeys,
          missingKeys,
          turnsSent,
          error: turnError ? turnError.message : null,
          aborted,
          filled,
          rows,
        };
      } catch (err) {
        token = "";
        const row = {
          Question: "Q5",
          Status: "error",
          Note: err && err.message ? err.message : String(err),
        };
        upsertReportRow(rows, row);
        const filled = reportAndToast(rows, { error: true });
        return { status: "error", note: row.Note, filled, rows };
      } finally {
        token = "";
        q5Abort = null;
      }
    })();
    try {
      return await q5FlowPromise;
    } finally {
      q5FlowPromise = null;
    }
  }

  function detectWorkerUrlFromDom(container) {
    if (typeof document === "undefined") return "";
    const fromInput = (el) => {
      const key = [
        el.name,
        el.id,
        el.getAttribute("placeholder"),
        el.getAttribute("aria-label"),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const val = (el.value || "").trim();
      if (val && /^https?:\/\//i.test(val) && /worker|url|endpoint|base/.test(key)) {
        return val.replace(/\/+$/, "");
      }
      return "";
    };
    if (container) {
      for (const el of container.querySelectorAll("input, textarea")) {
        const v = fromInput(el);
        if (v) return v;
      }
      for (const el of container.querySelectorAll("[id*='worker' i], [class*='worker' i], [data-worker]")) {
        const t = el.value || el.getAttribute("data-worker") || el.innerText || el.textContent || "";
        const m = String(t).match(/https?:\/\/[^\s"'<>]+/);
        if (m) return m[0].replace(/[).,;:'"\]]+$/g, "");
      }
    }
    // A Q7 or Q8 URL must never be mistaken for the Q6 ledger endpoint.
    return "";
  }

  function detectQ7InputsFromDom(container) {
    const out = {};
    if (!container || typeof document === "undefined") return out;
    for (const el of container.querySelectorAll("input, textarea")) {
      const key = [el.name, el.id, el.getAttribute("placeholder")]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const val = (el.value || "").trim();
      if (!val) continue;
      if (/entries|leaves|items|data/.test(key) && !/worker|url/.test(key)) out.entries = val;
      else if (/index|proof/.test(key) && /^\d+$/.test(val)) out.proofIndex = Number(val);
      else if (/worker|url|endpoint/.test(key) && /^https?:\/\//i.test(val)) out.workerUrl = val;
    }
    if (!out.entries) {
      for (const el of container.querySelectorAll("pre, code")) {
        const t = (el.textContent || "").trim();
        if (!t.startsWith("[")) continue;
        try {
          const arr = JSON.parse(t);
          if (Array.isArray(arr) && arr.length && arr.every((x) => typeof x === "string")) {
            out.entries = arr;
            break;
          }
        } catch {
          // ignore non-JSON blocks
        }
      }
    }
    if (!out.workerUrl) out.workerUrl = detectWorkerUrlFromDom(container);
    return out;
  }

  function detectQ8HistoryFromDom(container) {
    if (!container || typeof document === "undefined") return null;
    for (const el of container.querySelectorAll("input, textarea")) {
      const key = [el.name, el.id, el.getAttribute("placeholder")]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const val = (el.value || "").trim();
      if (val && /history|guess|bulls|cows/.test(key)) return val;
    }
    const text = container.innerText || container.textContent || "";
    const jsonMatch = text.match(/\[\s*\{[\s\S]*?"guess"[\s\S]*?\}\s*\]/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // ignore malformed JSON
      }
    }
    const lines = [];
    for (const line of text.split(/\n+/)) {
      const m = line.match(
        /\b(\d)\s*[ ,]*(\d)\s*[ ,]*(\d)\s*[ ,]*(\d)\b[^\n]{0,24}?(\d)\s*(?:bull|b)\b[^\n]{0,12}?(\d)\s*(?:cow|c)\b/i
      );
      if (m) lines.push(`${m[1]}${m[2]}${m[3]}${m[4]} ${m[5]}B ${m[6]}C`);
    }
    return lines.length ? lines.join("\n") : null;
  }

  function normalizeQNum(q) {
    let s = String(q ?? "")
      .trim()
      .toLowerCase()
      .replace(/^question/, "q")
      .replace(/^q[-_ ]?/, "");
    const n = Number(s);
    return Number.isInteger(n) && n >= 1 && n <= 10 ? n : null;
  }

  function setTextareaValueNative(ta, text) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    if (setter) setter.call(ta, text);
    else ta.value = text;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isValidQ7Q8UrlInput(answer, container) {
    return !!(
      answer &&
      container &&
      container.contains(answer) &&
      answer.tagName === "INPUT" &&
      String(answer.type || "").toLowerCase() === "url" &&
      !isInsideHelperUi(answer)
    );
  }

  async function solveForQuestion(num, ctx, options = {}, info = {}) {
    const container = info.container || null;
    const opts = { ...ctx, ...options };
    switch (num) {
      case 1:
        return { status: "ok", value: await solveQ1(opts) };
      case 2:
        return { status: "ok", value: await solveQ2(opts) };
      case 3: {
        const startUrl = String(opts.q3StartUrl || "").trim();
        if (!startUrl) {
          return {
            status: "needs_input",
            note: "Missing Q3 start URL in Q3 section. Run GA8Helper.run(3, { q3StartUrl: '...' }).",
          };
        }
        return { status: "ok", value: await solveQ3(opts) };
      }
      case 4: {
        const resolved = await resolveQ4Brief({ ...opts, q4Container: container });
        if (!resolved.brief) {
          return {
            status: "needs_input",
            note:
              resolved.note ||
              'Missing Q4 brief. Open the /formal/ link or run GA8Helper.run(4, { briefText: "..." }).',
          };
        }
        const value = await solveQ4({
          ...opts,
          briefText: resolved.brief,
          q4Brief: resolved.brief,
          brief: resolved.brief,
        });
        const parsed = parseQ4Brief(resolved.brief);
        const modelUrl = String(value.model_url || opts.model_url || opts.modelUrl || "").trim();
        let sourceNote;
        if (resolved.source === "fetch" && resolved.fetchInfo) {
          sourceNote = `Fetched Q4 brief from /formal/ (HTTP ${resolved.fetchInfo.status}) and solved (cost ${value.objective}).`;
        } else if (resolved.source === "manual") {
          sourceNote = `Used manual Q4 brief and solved (cost ${value.objective}).`;
        } else {
          sourceNote = `Used inline Q4 brief and solved (cost ${value.objective}).`;
        }
        if (resolved.fetchError && resolved.source !== "fetch") {
          sourceNote = `Q4 fetch issue: ${resolved.fetchError}. ${sourceNote}`;
        }
        if (!modelUrl) {
          const tokenNote = parsed.token ? ` (must contain instance token ${parsed.token})` : "";
          return {
            status: "ok",
            value,
            fillStatus: "filled (needs model_url)",
            note: `${sourceNote} Missing model_url: host your MiniZinc/z3-solver/ortools script${tokenNote} and replace the empty model_url in the answer JSON, or rerun GA8Helper.run(4, { model_url: "https://..." }).`,
          };
        }
        return {
          status: "ok",
          value,
          note: `${sourceNote} Included provided model_url.`,
        };
      }
      case 5: {
        const transcript =
          String(opts.q5Transcript || "").trim() ||
          scrapeQ5Transcript(container || ((detectQuestionMap().q5 || {}).container || null));
        const pairs = extractQ5ReceiptPairs(transcript);
        if (!/receipts unlocked/i.test(transcript) || !pairs.length) {
          return {
            status: "skipped",
            note: "No receipt pairs yet — run GA8Helper.solveQ5Auto() or use the bottom-right Q5 confirm bar (uses 6/12 Ask turns).",
          };
        }
        const value = await solveQ5({ ...opts, q5Transcript: transcript });
        const found = Q5_SETTING_KEYS.filter((k) => value[k]).length;
        if (!found) {
          return { status: "needs_input", note: "Receipts found but no setting values classified." };
        }
        return {
          status: "ok",
          value,
          note: `${found}/8 settings parsed from existing receipts.`,
        };
      }
      case 6: {
        const workerUrl = String(opts.workerUrl || detectWorkerUrlFromDom(container) || "")
          .trim()
          .replace(/\/+$/, "");
        if (!workerUrl) {
          return {
            status: "needs_input",
            note: "Missing Worker URL. Run GA8Helper.run(6, { workerUrl: 'https://...' }).",
          };
        }
        const value = await solveQ6({
          ...opts,
          workerUrl,
          attestKey: options.attestKey ?? ctx.attestKey,
          nonce: options.nonce ?? ctx.nonce,
        });
        if (value && value.status === "ready") {
          return {
            status: "needs_input",
            note: "Missing Worker URL. Run GA8Helper.run(6, { workerUrl: 'https://...' }).",
          };
        }
        return { status: "ok", value };
      }
      case 7: {
        // Live Q7 (#q-merkle-vault-server) is input[type="url"], not a JSON box.
        const url = String(opts.url || opts.q7Url || "").trim();
        if (!url) {
          return {
            status: "needs_input",
            note: 'Missing Merkle Vault URL (RFC 6962). Deploy Worker and run GA8Helper.run(7, { url: "https://..." }).',
          };
        }
        return {
          status: "ok",
          value: { url },
          note: "Using provided Merkle Vault solver URL (input[type=url]).",
        };
      }
      case 8: {
        // Live Q8 (#q-codebreaker-server) is input[type="url"], not a JSON box.
        const url = String(opts.url || opts.q8Url || "").trim();
        if (!url) {
          return {
            status: "needs_input",
            note: 'Missing Codebreaker solver URL (Bulls & Cows). Deploy Worker and run GA8Helper.run(8, { url: "https://..." }).',
          };
        }
        return {
          status: "ok",
          value: { url },
          note: "Using provided Codebreaker solver URL (input[type=url]).",
        };
      }
      case 9:
        return {
          status: "needs_input",
          note: "Build and deploy your own unique Q9 skill and transcript server. Sharing a skill or URL with another student risks a score of 0.",
        };
      case 10:
        return {
          status: "needs_input",
          note: `Missing Q10 GitHub repo / Colab model.json run (10-char alphabet detected: ${opts.q10Chars || "not found"}).`,
        };
      default:
        return { status: "error", note: `Unknown question number: ${num}` };
    }
  }

  const DEPLOY_ORIGIN = "https://ga8-solver.pages.dev";
  let deployment = null;

  function missingWorkers(map, options, numbers = [6, 7, 8]) {
    return numbers.filter(n => {
      const { answer, container } = map[`q${n}`] || {};
      if (!isValidQuestionAnswer(answer, container, n) || answer.disabled || answer.readOnly ||
          !answer.matches(EXACT_Q_ANSWER_SELECTORS[n]) || !container.matches(EXACT_Q_CONTAINER_SELECTORS[n]) ||
          answer.value.trim()) return false;
      if (n === 6) return ["url", "text"].includes(answer.type) && !options.workerUrl && !detectWorkerUrlFromDom(container);
      return !options.url && !options[`q${n}Url`];
    });
  }

  function applyWorkerUrls(numbers, urls) {
    const map = detectQuestionMap();
    const filled = [];
    for (const n of missingWorkers(map, {}, numbers)) {
      const url = urls[`q${n}`];
      // Only an unadorned HTTPS workers.dev origin may cross the boundary.
      if (typeof url !== "string" || !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url)) continue;
      setNativeInputValue(map[`q${n}`].answer, url);
      filled.push(`Q${n}`);
    }
    return filled;
  }

  function startDeployment(numbers) {
    if (!numbers.length || deployment || window.location.origin !== "https://exam.sanand.workers.dev") return;
    const destination = DEPLOY_ORIGIN + "/deploy/#workers=" + numbers.join(",");
    document.querySelector('[data-ga8-toast="deployment"]')?.remove();
    const notice = document.createElement("aside");
    notice.setAttribute("data-ga8-toast", "deployment");
    notice.style.cssText = "position:fixed;right:16px;top:16px;max-width:min(360px,85vw);z-index:2147483647;" +
      "background:#0d0f12;color:#f0f2f5;border:1px solid #3a4048;padding:12px;font:14px/1.4 system-ui";
    const message = document.createElement("div");
    message.setAttribute("role", "status");
    const retry = makeToastButton("Open deployment", launch, { primary: true });
    const dismiss = makeToastButton("Dismiss", () => {
      disconnect();
      notice.remove();
    });
    notice.append(message, retry, dismiss);
    document.body.appendChild(notice);
    deployment = notice;
    let popup, channel, timer;

    function disconnect() {
      window.removeEventListener("message", connect);
      clearInterval(timer);
      channel?.close();
      channel = null;
      popup = null;
      deployment = null;
    }

    function finish(text, canRetry = false) {
      disconnect();
      message.textContent = text;
      retry.hidden = !canRetry;
    }

    function connect(event) {
      if (!popup || event.origin !== DEPLOY_ORIGIN || event.source !== popup ||
          event.data?.type !== "ga8-deployment-ready" || event.ports?.length !== 1) return;
      window.removeEventListener("message", connect);
      channel = event.ports[0];
      channel.onmessage = ({ data }) => {
        if (data?.type === "unavailable") {
          finish("Deployment unavailable. See the trusted window for details.", true);
        } else if (data?.type === "verified" && data.urls && typeof data.urls === "object") {
          const filled = applyWorkerUrls(numbers, data.urls);
          finish(filled.length ? `Filled ${filled.join(", ")}. Claim your Workers in the deployment window.` :
            "No empty matching fields. See the verified URLs in the deployment window.");
        }
      };
    }

    function launch() {
      if (popup || (deployment && deployment !== notice)) return;
      deployment = notice;
      try {
        popup = window.open("about:blank", "_blank", "popup,width=740,height=850");
        if (!popup) throw new Error("Popup blocked");
        // Navigate without the exam URL as referrer. The trusted page detaches
        // its opener after transferring a one-use channel for public URLs.
        const link = popup.document.createElement("a");
        link.href = destination;
        link.rel = "noreferrer";
        link.referrerPolicy = "no-referrer";
        popup.document.body.appendChild(link);
        window.addEventListener("message", connect);
        link.click();
        retry.hidden = true;
        message.textContent = "Continue deployment in the ga8-solver.pages.dev window.";
        const deadline = Date.now() + 25 * 60 * 1000;
        timer = setInterval(() => {
          if (popup.closed || Date.now() > deadline) {
            finish("Deployment window closed or timed out. Check your run before retrying.", true);
          }
        }, 1000);
      } catch {
        popup?.close();
        finish("Allow popups or click Open deployment to continue on ga8-solver.pages.dev.", true);
      }
    }
    launch();
  }

  let autoFillRunning = null;

  async function autoFillAll(options = {}) {
    if (autoFillRunning) return autoFillRunning;
    autoFillRunning = (async () => {
      const overwrite = options.overwrite === true;
      const opts = { ...options };
      delete opts.token;
      delete opts._rows;
      delete opts._fromAutoFill;
      showToast("GA8 auto-fill running...", { sticky: true });
      const qmap = detectQuestionMap();
      const ctx = extractContext();
      const pendingWorkers = missingWorkers(qmap, opts);
      startDeployment(pendingWorkers);
      const rows = [];
      let filled = 0;

      const fillStandard = async (n) => {
        const info = qmap[`q${n}`] || {};
        const answer = info.answer || null;
        try {
          if (pendingWorkers.includes(n)) {
            rows.push({ Question: `Q${n}`, Status: "needs_input", Note: "Open the trusted deployment window to continue." });
            return;
          }
          if (!answer) {
            if (n >= 6) {
              const solved = await solveForQuestion(n, ctx, opts, info);
              rows.push({
                Question: `Q${n}`,
                Status: solved.status === "ok" ? "no_answer_box" : solved.status,
                Note:
                  solved.status === "ok"
                    ? "Solved, but no matching answer control was detected inside this question's own <details> element."
                    : solved.note || "",
              });
            } else {
              rows.push({
                Question: `Q${n}`,
                Status: "no_answer_box",
                Note: "Could not locate an answer textarea inside this question's own <details> element.",
              });
            }
            return;
          }
          const solved = await solveForQuestion(n, ctx, opts, info);
          if (solved.status !== "ok") {
            rows.push({
              Question: `Q${n}`,
              Status: solved.status,
              Note: solved.note || "",
            });
            return;
          }
          // Q7/Q8 live answers are input[type="url"], never JSON textareas.
          if (n === 7 || n === 8) {
            const url = String((solved.value && solved.value.url) || "").trim();
            if (!isValidQ7Q8UrlInput(answer, info.container)) {
              rows.push({
                Question: `Q${n}`,
                Status: "error",
                Note: `Q${n} answer control is not input[type="url"] inside the question's own <details> element; nothing written.`,
              });
              return;
            }
            if (!url) {
              rows.push({
                Question: `Q${n}`,
                Status: "needs_input",
                Note: solved.note || `Missing URL for Q${n}.`,
              });
              return;
            }
            if (!overwrite && answer.value && answer.value.trim()) {
              rows.push({
                Question: `Q${n}`,
                Status: "skipped_existing",
                Note: "URL input already has content (pass { overwrite: true } to replace).",
              });
              return;
            }
            setNativeInputValue(answer, url);
            filled += 1;
            rows.push({
              Question: `Q${n}`,
              Status: "filled",
              Note: solved.note || `Wrote URL to input#${answer.id}.`,
            });
            return;
          }
          const text = safeJsonStringify(solved.value);
          if (!overwrite && answer.value && answer.value.trim()) {
            rows.push({
              Question: `Q${n}`,
              Status: "skipped_existing",
              Note: "Answer box already has content (pass { overwrite: true } to replace).",
            });
            return;
          }
          if (answer.tagName === "TEXTAREA") setTextareaValueNative(answer, text);
          else setNativeInputValue(answer, text);
          filled += 1;
          rows.push({
            Question: `Q${n}`,
            Status: "filled",
            Note: solved.note || `Wrote ${text.length} chars to answer control.`,
          });
        } catch (err) {
          rows.push({
            Question: `Q${n}`,
            Status: "error",
            Note: err && err.message ? err.message : String(err),
          });
        }
      };

      // Run Q1–Q4 and DOM-solvable Q6–Q8 (plus Q9/Q10 skip reports) first.
      for (const n of [1, 2, 3, 4, 6, 7, 8, 9, 10]) {
        await fillStandard(n);
      }

      // Q5 last: inspect mapped Q5 container, parse immediately if all 8 keys
      // are already unlocked, otherwise show the minimal in-toast token bar.
      let q5Pending = false;
      const q5Info = qmap.q5 || {};
      try {
        const existing = await parseQ5Existing(q5Info, { ...opts, overwrite }, ctx);
        if (existing.keys.length === Q5_SETTING_KEYS.length) {
          const q5Fill = fillQ5Answer(q5Info, existing.value, { overwrite });
          const row = makeQ5Row({
            foundCount: 8,
            missingKeys: [],
            fill: q5Fill,
            error: null,
            aborted: false,
            turnsSent: 0,
            existing: true,
          });
          rows.push(row);
          if (q5Fill.filled) filled += 1;
        } else {
          const tokenInput = findQ5TokenInput(q5Info.container);
          const hasTokenInput = !!tokenInput;
          const hasPageToken = !!(tokenInput && (tokenInput.value || "").trim());
          const already = existing.keys.length
            ? ` ${existing.keys.length}/8 keys already unlocked.`
            : "";
          let status;
          let note;
          if (!hasTokenInput) {
            status = "awaiting_confirmation";
            note = `Confirm "Solve Q5" in the bottom-right bar (uses 6/12 Ask turns, no token input on page).${already}`;
          } else if (hasPageToken) {
            status = "awaiting_confirmation";
            note = `Token input already filled on page; confirm "Run Q5 (uses 6 turns)" in the bottom-right bar.${already}`;
          } else {
            status = "awaiting_token";
            note = `Enter AI Pipe token in the bottom-right bar (memory only) to run Q5.${already}`;
          }
          rows.push({ Question: "Q5", Status: status, Note: note });
          q5Pending = true;
        }
      } catch (err) {
        rows.push({
          Question: "Q5",
          Status: "error",
          Note: err && err.message ? err.message : String(err),
        });
      }

      rows.sort((a, b) => questionRowNumber(a) - questionRowNumber(b));
      console.table(rows);
      state.lastReport = rows;
      state.context = ctx;

      if (q5Pending) {
        Promise.resolve()
          .then(() => solveQ5Auto({ ...opts, overwrite, _rows: rows }))
          .catch((err) => {
            console.error("Q5 auto-run failed:", err);
            showToast("Q5 auto-run failed — see console", { error: true });
          });
      } else {
        showToast(`GA8: filled ${filled} questions — review & click Check/Save manually`);
      }
      return { filled, rows, context: ctx, q5Pending };
    })();
    try {
      return await autoFillRunning;
    } finally {
      autoFillRunning = null;
    }
  }

  async function run(qNum, options = {}) {
    const n = normalizeQNum(qNum);
    if (!n) throw new Error(`Invalid question number: ${qNum}`);
    const qmap = detectQuestionMap();
    const info = qmap[`q${n}`] || {};
    const ctx = { ...extractContext(), ...options };
    const solved = await solveForQuestion(n, ctx, options, info);
    if (n >= 6 && n <= 8 && solved.status === "needs_input") {
      startDeployment(missingWorkers(qmap, options, [n]));
    }
    let fill = { filled: false, reason: "not_attempted" };
    if (solved.status === "ok") {
      const answer = n === 5 ? findQ5AnswerTextarea(info) : info.answer;
      if (n === 7 || n === 8) {
        const url = String((solved.value && solved.value.url) || "").trim();
        if (!isValidQ7Q8UrlInput(answer, info.container)) {
          fill = { filled: false, reason: "no_url_input" };
        } else if (!url) {
          fill = { filled: false, reason: "missing_url" };
        } else if (!options.overwrite && answer.value && answer.value.trim()) {
          fill = { filled: false, reason: "already_filled" };
        } else {
          setNativeInputValue(answer, url);
          fill = { filled: true, reason: "filled" };
        }
      } else if (!answer) {
        fill = { filled: false, reason: "no_answer_box" };
      } else if (!options.overwrite && answer.value && answer.value.trim()) {
        fill = { filled: false, reason: "already_filled" };
      } else if (answer.tagName === "TEXTAREA") {
        setTextareaValueNative(answer, safeJsonStringify(solved.value));
        fill = { filled: true, reason: "filled" };
      } else {
        setNativeInputValue(answer, safeJsonStringify(solved.value));
        fill = { filled: true, reason: "filled" };
      }
    }
    const row = {
      Question: `Q${n}`,
      Status: solved.status === "ok" ? (fill.filled ? "filled" : fill.reason) : solved.status,
      Note: solved.note || (solved.status === "ok" ? "Solved." : ""),
    };
    console.table([row]);
    return {
      question: `Q${n}`,
      status: row.Status,
      note: row.Note,
      result: solved.value ?? null,
      fill,
    };
  }

  async function runAll(options = {}) {
    return autoFillAll(options);
  }

  async function sendNextQ5() {
    const idx = state.q5PromptIndex % Q5_PROMPTS.length;
    const prompt = Q5_PROMPTS[idx];
    const outcome = await sendQ5Prompt(prompt);
    state.q5PromptIndex = (idx + 1) % Q5_PROMPTS.length;
    const info = { index: idx + 1, prompt, ...outcome };
    console.log(`Q5 prompt Q${idx + 1}:`, prompt, outcome);
    return info;
  }

  async function copyQ5Prompts() {
    const all = Q5_PROMPTS.map((p, i) => `Q${i + 1}: ${p}`).join("\n\n");
    const ok = await copyText(all);
    console.log(ok ? "Copied all 6 Q5 SOP prompts." : "Could not copy Q5 prompts.");
    return { copied: ok, count: Q5_PROMPTS.length, prompts: Q5_PROMPTS.slice() };
  }

  function injectStyles() {
    document.getElementById(STYLE_ID)?.remove();
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        right: 16px;
        bottom: 16px;
        width: 390px;
        max-height: 82vh;
        display: flex;
        flex-direction: column;
        background: #0d0f12;
        color: #f0f2f5;
        border: 1px solid #3a4048;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 12px;
        line-height: 1.4;
        z-index: 2147483647;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
      }
      #${PANEL_ID} * {
        box-sizing: border-box;
        border-radius: 0;
      }
      #${PANEL_ID} .ga8-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 8px 10px;
        background: #171b20;
        border-bottom: 1px solid #3a4048;
        cursor: move;
        user-select: none;
      }
      #${PANEL_ID} .ga8-title {
        font-weight: 700;
        letter-spacing: 0.04em;
        color: #ffffff;
      }
      #${PANEL_ID} .ga8-head-btns {
        display: flex;
        gap: 4px;
      }
      #${PANEL_ID} .ga8-body {
        overflow-y: auto;
        padding: 8px 10px;
      }
      #${PANEL_ID} .ga8-meta {
        font-size: 11px;
        color: #9aa4b2;
        border-bottom: 1px solid #262b33;
        padding-bottom: 6px;
        margin-bottom: 8px;
      }
      #${PANEL_ID} .ga8-row {
        border: 1px solid #2a3038;
        background: #12161b;
        padding: 6px 8px;
        margin-bottom: 6px;
      }
      #${PANEL_ID} .ga8-row-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      #${PANEL_ID} .ga8-row-title {
        display: flex;
        gap: 6px;
        align-items: baseline;
      }
      #${PANEL_ID} .ga8-id {
        font-weight: 700;
        color: #e6ff70;
      }
      #${PANEL_ID} .ga8-desc {
        color: #c5cdd8;
        font-size: 11px;
      }
      #${PANEL_ID} .ga8-actions {
        display: flex;
        gap: 4px;
        flex-shrink: 0;
      }
      #${PANEL_ID} .ga8-extra {
        display: flex;
        gap: 4px;
        flex-wrap: wrap;
        margin-top: 5px;
      }
      #${PANEL_ID} button {
        background: #1f252d;
        color: #f0f2f5;
        border: 1px solid #4c5561;
        padding: 3px 7px;
        font-family: inherit;
        font-size: 11px;
        cursor: pointer;
      }
      #${PANEL_ID} button:hover {
        background: #2f3844;
        border-color: #ffffff;
      }
      #${PANEL_ID} button.ga8-primary {
        background: #e6ff70;
        color: #0d0f12;
        border-color: #e6ff70;
        font-weight: 700;
      }
      #${PANEL_ID} button.ga8-primary:hover {
        background: #d4f04f;
      }
      #${PANEL_ID} input,
      #${PANEL_ID} textarea {
        width: 100%;
        margin-top: 5px;
        padding: 4px 6px;
        background: #090b0d;
        color: #f0f2f5;
        border: 1px solid #303742;
        font-family: inherit;
        font-size: 11px;
        resize: vertical;
      }
      #${PANEL_ID} pre {
        margin: 5px 0 0 0;
        padding: 5px 6px;
        background: #090b0d;
        border: 1px solid #262b33;
        color: #b7f5a6;
        font-size: 10px;
        max-height: 110px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
      }
      #${PANEL_ID} .ga8-status-err {
        color: #ff8e8e;
      }
      #${PANEL_ID} .ga8-foot {
        padding: 6px 10px;
        border-top: 1px solid #3a4048;
        background: #171b20;
        color: #9aa4b2;
        font-size: 10px;
      }
    `;
    document.head.appendChild(style);
  }

  function makeDraggable(panel, handle) {
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;

    handle.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "BUTTON") return;
      dragging = true;
      const rect = panel.getBoundingClientRect();
      panel.style.left = rect.left + "px";
      panel.style.top = rect.top + "px";
      panel.style.right = "auto";
      panel.style.bottom = "auto";
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const nx = Math.max(0, Math.min(window.innerWidth - 80, origLeft + (e.clientX - startX)));
      const ny = Math.max(0, Math.min(window.innerHeight - 36, origTop + (e.clientY - startY)));
      panel.style.left = nx + "px";
      panel.style.top = ny + "px";
    });

    window.addEventListener("mouseup", () => {
      dragging = false;
    });
  }

  function closePanel() {
    document.getElementById(PANEL_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
  }

  function openPanel() {
    closePanel();
    injectStyles();
    state.context = extractContext();

    const panel = document.createElement("div");
    panel.id = PANEL_ID;

    const head = document.createElement("div");
    head.className = "ga8-head";
    const title = document.createElement("span");
    title.className = "ga8-title";
    title.textContent = "GA8 HELPER // LOCAL";
    const headBtns = document.createElement("div");
    headBtns.className = "ga8-head-btns";

    const rescanBtn = document.createElement("button");
    rescanBtn.textContent = "Rescan";
    const minBtn = document.createElement("button");
    minBtn.textContent = "_";
    minBtn.title = "Minimize";
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "X";
    closeBtn.title = "Close";
    headBtns.append(rescanBtn, minBtn, closeBtn);
    head.append(title, headBtns);

    const body = document.createElement("div");
    body.className = "ga8-body";

    const meta = document.createElement("div");
    meta.className = "ga8-meta";
    const updateMeta = () => {
      const found = [];
      if (state.context.q3StartUrl) found.push("Q3 URL");
      if (state.context.q4Brief) found.push("Q4 brief");
      if (state.context.q10Chars) found.push(`Q10=${state.context.q10Chars}`);
      meta.textContent =
        `Host: ${state.context.host || "local"} | Detected: ${found.length ? found.join(", ") : "none"}`;
    };
    updateMeta();
    body.appendChild(meta);

    const inputs = {};

    for (const task of TASKS) {
      const row = document.createElement("div");
      row.className = "ga8-row";

      const top = document.createElement("div");
      top.className = "ga8-row-top";

      const rowTitle = document.createElement("div");
      rowTitle.className = "ga8-row-title";
      const idEl = document.createElement("span");
      idEl.className = "ga8-id";
      idEl.textContent = task.label;
      const descEl = document.createElement("span");
      descEl.className = "ga8-desc";
      descEl.textContent = task.desc;
      rowTitle.append(idEl, descEl);

      const actions = document.createElement("div");
      actions.className = "ga8-actions";
      const runBtn = document.createElement("button");
      runBtn.className = "ga8-primary";
      runBtn.textContent = "Run";
      const copyBtn = document.createElement("button");
      copyBtn.textContent = "Copy JSON";
      actions.append(runBtn, copyBtn);
      top.append(rowTitle, actions);
      row.appendChild(top);

      let inputEl = null;
      if (task.inputKey) {
        inputEl = document.createElement(task.multiline ? "textarea" : "input");
        if (task.multiline) inputEl.rows = 2;
        inputEl.placeholder = task.inputPlaceholder || "";
        inputEl.value = state.context[task.inputKey] || "";
        inputs[task.id] = inputEl;
        row.appendChild(inputEl);
      }

      if (task.id === "q5") {
        const extra = document.createElement("div");
        extra.className = "ga8-extra";
        const sendNextBtn = document.createElement("button");
        sendNextBtn.textContent = "Send Next Q5 Prompt";
        const copyAllBtn = document.createElement("button");
        copyAllBtn.textContent = "Copy All 6 Prompts";
        extra.append(sendNextBtn, copyAllBtn);
        row.appendChild(extra);

        sendNextBtn.addEventListener("click", async () => {
          const idx = state.q5PromptIndex % Q5_PROMPTS.length;
          const prompt = Q5_PROMPTS[idx];
          sendNextBtn.disabled = true;
          const prev = sendNextBtn.textContent;
          try {
            const outcome = await sendQ5Prompt(prompt);
            state.q5PromptIndex = (idx + 1) % Q5_PROMPTS.length;
            sendNextBtn.textContent = outcome.sent
              ? `Sent Q${idx + 1}`
              : outcome.copied
                ? `Copied Q${idx + 1}`
                : `Q${idx + 1} Ready`;
          } catch {
            sendNextBtn.textContent = "Failed";
          } finally {
            setTimeout(() => {
              sendNextBtn.disabled = false;
              sendNextBtn.textContent = prev;
            }, 1200);
          }
        });

        copyAllBtn.addEventListener("click", async () => {
          const all = Q5_PROMPTS.map((p, i) => `Q${i + 1}: ${p}`).join("\n\n");
          const ok = await copyText(all);
          const prev = copyAllBtn.textContent;
          copyAllBtn.textContent = ok ? "Copied" : "Failed";
          setTimeout(() => (copyAllBtn.textContent = prev), 1200);
        });
      }

      const outPre = document.createElement("pre");
      outPre.style.display = "none";
      row.appendChild(outPre);

      const showOutput = (data, isErr = false) => {
        state.results[task.id] = data;
        outPre.style.display = "block";
        outPre.className = isErr ? "ga8-status-err" : "";
        outPre.textContent = safeJsonStringify(data);
      };

      runBtn.addEventListener("click", async () => {
        const ctx = { ...state.context };
        if (task.inputKey && inputEl) {
          ctx[task.inputKey] = inputEl.value;
        }
        runBtn.disabled = true;
        const prev = runBtn.textContent;
        runBtn.textContent = "...";
        try {
          const result = await task.run(ctx);
          showOutput(result, false);
        } catch (err) {
          showOutput({ status: "error", error: err && err.message ? err.message : String(err) }, true);
        } finally {
          runBtn.disabled = false;
          runBtn.textContent = prev;
        }
      });

      copyBtn.addEventListener("click", async () => {
        let payload = state.results[task.id];
        if (payload === undefined) {
          try {
            const ctx = { ...state.context };
            if (task.inputKey && inputEl) ctx[task.inputKey] = inputEl.value;
            payload = await task.run(ctx);
            showOutput(payload, false);
          } catch (err) {
            payload = { status: "error", error: err && err.message ? err.message : String(err) };
            showOutput(payload, true);
          }
        }
        const ok = await copyText(safeJsonStringify(payload));
        const prev = copyBtn.textContent;
        copyBtn.textContent = ok ? "Copied" : "Failed";
        setTimeout(() => (copyBtn.textContent = prev), 1200);
      });

      body.appendChild(row);
    }

    const foot = document.createElement("div");
    foot.className = "ga8-foot";
    foot.textContent = "Read-only helper. Never clicks Check or Save. Zero telemetry.";

    panel.append(head, body, foot);
    document.body.appendChild(panel);
    makeDraggable(panel, head);

    rescanBtn.addEventListener("click", () => {
      state.context = extractContext();
      for (const task of TASKS) {
        if (task.inputKey && inputs[task.id] && !inputs[task.id].value && state.context[task.inputKey]) {
          inputs[task.id].value = state.context[task.inputKey];
        }
      }
      updateMeta();
    });

    minBtn.addEventListener("click", () => {
      state.minimized = !state.minimized;
      body.style.display = state.minimized ? "none" : "block";
      foot.style.display = state.minimized ? "none" : "block";
      minBtn.textContent = state.minimized ? "+" : "_";
    });

    closeBtn.addEventListener("click", closePanel);
  }

  // Export public API on window
  const api = {
    version: "2.1.0",
    extractContext,
    detectQuestionMap,
    autoFillAll,
    runAll,
    run,
    solveQ5Auto,
    sendNextQ5,
    copyQ5Prompts,
    sendQ5Prompt,
    solveQ1,
    solveQ2,
    solveQ3,
    solveQ4,
    solveQ5,
    Q5_PROMPTS,
    solveQ6,
    solveQ7,
    solveQ8,
    parseQ4Brief,
    solveQ4Problem,
    verifyMerkleProof,
    bcNextGuess,
    openPanel,
    closePanel,
    removeToast,
  };

  window.GA8Helper = api;
  if (typeof document !== "undefined" && document.body) {
    const startAutoFill = () => {
      Promise.resolve()
        .then(() => api.autoFillAll({ overwrite: false }))
        .catch((err) => {
          console.error("GA8 auto-fill failed:", err);
          showToast("GA8 auto-fill failed — see console", { error: true });
        });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startAutoFill, { once: true });
    } else {
      startAutoFill();
    }
  }
})();
