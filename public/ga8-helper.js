/**
 * GA8 Educational Helper Toolkit — Browser Console Utility
 * Target page: exam.sanand.workers.dev (or any compatible TDS GA8 page)
 *
 * Privacy: 100% client-side. Zero telemetry. Never sends data to third parties.
 * Safety: Never auto-clicks Check, Save, or Submit buttons on the exam page.
 *
 * Usage:
 *   Paste into DevTools Console, or load via:
 *   await import('https://<your-host>/ga8-helper.js')
 *
 * Hooks:
 *   window.GA8Helper.solveQ1(ctx) -> verified burn-chain answer JSON
 *   window.GA8Helper.solveQ2(ctx) -> phish-triage answer JSON array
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
      };
    }
    const bodyText = document.body ? document.body.innerText : "";
    const pageUrl = window.location.href;
    const params = new URLSearchParams(window.location.search);

    const links = Array.from(document.querySelectorAll("a[href]")).map((a) => a.href);
    const q3UrlMatch =
      links.find((u) => /\/(start|memo|desk)\b/i.test(u) && u.includes("?")) ||
      (bodyText.match(/https?:\/\/[^\s"'<>]+\/(?:start|memo|desk)[^\s"'<>]*/i) || [])[0] ||
      "";

    // Attempt to grab the night shift brief text for Q4 if present on the page.
    let q4Brief = "";
    const briefIdx = bodyText.indexOf("NIGHT SHIFT ASSIGNMENT BRIEF");
    if (briefIdx >= 0) {
      const start = Math.max(0, briefIdx - 40);
      const endMatch = bodyText.slice(briefIdx).match(/OBJECTIVE\.[\s\S]{0,600}/);
      q4Brief = endMatch
        ? bodyText.slice(start, briefIdx + endMatch.index + endMatch[0].length)
        : bodyText.slice(start, start + 5000);
    }

    // Attempt to detect a 10-character uppercase Q10 alphabet on the page.
    const q10Match = bodyText.match(
      /(?:10\s+(?:unique\s+)?characters|your\s+(?:10\s+)?chars?)[^\n]{0,60}\b([0-9A-Z]{10})\b/i
    );

    // Collect read-only question headings/sections when present.
    const sections = {};
    document.querySelectorAll("[id], section, article, .question").forEach((el) => {
      const id = (el.id || "").toLowerCase();
      const match = id.match(/\bq([1-9]|10)\b/);
      if (match) {
        const key = "q" + match[1];
        if (!sections[key]) {
          sections[key] = (el.innerText || "").slice(0, 6000);
        }
      }
    });

    const queryParams = Object.fromEntries(params.entries());
    return {
      extractedAt: new Date().toISOString(),
      pageUrl,
      host: window.location.host,
      queryParams,
      email: readCredential({ queryParams }, "email"),
      quizSign: readCredential({ queryParams }, "quizSign"),
      q3StartUrl: q3UrlMatch,
      q4Brief,
      q10Chars: q10Match ? q10Match[1] : "",
      sectionKeys: Object.keys(sections).sort(),
      sections,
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
    const brief = (ctx.q4Brief || ctx.brief || "").trim();
    if (!brief) {
      return {
        status: "needs_input",
        error: "Paste the Q4 Night Shift Assignment Brief (Sections A-H) into the input box or ctx.q4Brief.",
      };
    }
    const parsed = parseQ4Brief(brief);
    return solveQ4Problem(parsed);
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

  function scrapeQ5Transcript() {
    if (typeof document === "undefined") return "";
    const insidePanel = (el) => el.closest && el.closest(`#${PANEL_ID}`);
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
      const t = el.innerText || el.textContent || "";
      if (t.length > best.length && /receipts unlocked/i.test(t)) best = t;
    }
    if (best) return best;

    const sections = Array.from(document.querySelectorAll("section, article, .question"));
    let bestSection = "";
    for (const el of sections) {
      if (insidePanel(el)) continue;
      const t = el.innerText || el.textContent || "";
      if (/receipts unlocked/i.test(t) && t.length > bestSection.length) bestSection = t;
    }
    if (bestSection) return bestSection;

    return document.body ? document.body.innerText || document.body.textContent || "" : "";
  }

  function extractQ5ReceiptPairs(transcript) {
    const text = String(transcript || "");
    const lines = text.split(/\r?\n/);
    const pairs = [];
    const arrowRe = /(.+?)\s*(?:→|->|=>)\s*([A-Za-z0-9_-]+)/g;
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!/receipts unlocked/i.test(line)) continue;
      const after = line.replace(/^.*?receipts unlocked\s*:?\s*/i, "");
      arrowRe.lastIndex = 0;
      let m;
      while ((m = arrowRe.exec(after))) {
        const value = m[1]
          .trim()
          .replace(/^[\s,;|•\-]+/, "")
          .replace(/^["'`]+|["'`]+$/g, "");
        const receipt = m[2].trim();
        if (value && receipt) {
          const context = lines
            .slice(Math.max(0, li - 3), Math.min(lines.length, li + 2))
            .join(" ");
          pairs.push({ value, receipt, context });
        }
      }
    }
    if (!pairs.length) {
      const re = /receipts unlocked\s*:?\s*(.+?)\s*(?:→|->|=>)\s*([A-Za-z0-9_-]+)/gi;
      let m;
      while ((m = re.exec(text))) {
        const value = m[1]
          .trim()
          .replace(/^[\s,;|•\-]+/, "")
          .replace(/^["'`]+|["'`]+$/g, "");
        const receipt = m[2].trim();
        if (value && receipt) pairs.push({ value, receipt, context: m[0] });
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
      /^(date_format|currency|include_tax|rounding|sort_by|top_n|include_returns|weekend_handling)\s*[:=]\s*(.+)$/i
    );
    if (prefixed) v = prefixed[2].trim();
    return v;
  }

  function classifyQ5SettingValue(value, context = "") {
    const raw = String(value || "").trim();
    const v = raw.toLowerCase();
    const ctx = String(context || "").toLowerCase();
    if (!raw) return null;

    if (
      /(?:yyyy|yy|dd|mm)[\/\-.\s]/i.test(raw) ||
      /^(?:dd|mm|yyyy|yy)[\/\-.\s]/i.test(raw) ||
      /\b(?:dd|mm|yyyy)[\/\-.\s]/.test(v)
    ) {
      return "date_format";
    }
    if (
      /tax[_\-\s]?(?:included|excluded|inclusive|exclusive)|(?:include|exclude|with|without)[_\-\s]?tax|tax[_\-\s]?(?:in|ex)|^(?:inclusive|exclusive)$/i.test(
        raw
      )
    ) {
      return "include_tax";
    }
    if (/return|^(?:net|gross)(?:[_\-\s]?sales)?$/i.test(raw)) return "include_returns";
    if (
      /weekend|saturday|sunday|monday|friday|tuesday|wednesday|thursday|business[_\-\s]?day|weekday|roll/i.test(
        raw
      )
    ) {
      return "weekend_handling";
    }
    if (
      /round|half[_\-\s]?(?:up|down|even)|banker|ceil|floor|truncat|nearest/i.test(raw)
    ) {
      return "rounding";
    }
    if (
      /sort|revenue|units|quantity|qty|sales|amount|profit|margin|price|name|date/i.test(raw)
    ) {
      return "sort_by";
    }
    if (/^(?:top[_\-\s]?)?\d+$/i.test(raw) || /^all$/i.test(raw) || /^top[_\-\s]?(?:all|n)$/i.test(raw)) {
      return "top_n";
    }
    if (
      /\b(?:inr|usd|eur|gbp|jpy|aud|cad|sgd|aed|cny|chf|nzd|zar)\b/i.test(raw) ||
      /^(?:rs\.?|₹|\$|€|£|¥)$/i.test(raw) ||
      /rupee|dollar|euro|pound|yen|currency/i.test(raw)
    ) {
      return "currency";
    }

    // Ambiguous bare values: resolve using the closest keyword in nearby context.
    if (/^(?:include|exclude|included|excluded|yes|no|true|false|with|without)$/i.test(raw)) {
      const scored = [
        ["include_returns", ctx.lastIndexOf("return")],
        ["include_tax", ctx.lastIndexOf("tax")],
        ["weekend_handling", ctx.lastIndexOf("weekend")],
      ]
        .filter(([, idx]) => idx >= 0)
        .sort((a, b) => b[1] - a[1]);
      if (scored.length) return scored[0][0];
    }
    if (/^\d+$/.test(raw)) return "top_n";
    if (/^[A-Z]{3}$/.test(raw)) return "currency";
    if (/[\/\-.]/.test(raw) && /[ymd]/i.test(raw)) return "date_format";

    if (/date_format|date format/.test(ctx)) return "date_format";
    if (/currency/.test(ctx)) return "currency";
    if (/include_tax|tax/.test(ctx)) return "include_tax";
    if (/rounding|round/.test(ctx)) return "rounding";
    if (/sort_by|sort by|ranking/.test(ctx)) return "sort_by";
    if (/top_n|top n|rows/.test(ctx)) return "top_n";
    if (/include_returns|returns/.test(ctx)) return "include_returns";
    if (/weekend_handling|weekend/.test(ctx)) return "weekend_handling";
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

  function isElementVisible(el) {
    if (!el) return false;
    if (el.closest && el.closest(`#${PANEL_ID}`)) return false;
    const style = typeof window !== "undefined" && window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
      return false;
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return !rect || (rect.width > 0 && rect.height > 0);
  }

  function findQ5ChatInput() {
    if (typeof document === "undefined") return null;
    const selector = "textarea, input[type='text'], input:not([type]), [contenteditable='true']";
    const candidates = [];

    const q5Els = Array.from(
      document.querySelectorAll("[id], [class], [data-question], [data-q]")
    ).filter((el) => {
      if (el.closest && el.closest(`#${PANEL_ID}`)) return false;
      const id = (el.id || "").toLowerCase();
      const cls = typeof el.className === "string" ? el.className.toLowerCase() : "";
      const dq = (el.getAttribute("data-question") || el.getAttribute("data-q") || "").toLowerCase();
      return /\bq5\b|question[-_ ]?5|q-5/.test(id + " " + cls + " " + dq);
    });
    for (const container of q5Els) {
      container.querySelectorAll(selector).forEach((el) => {
        if (isElementVisible(el)) candidates.push(el);
      });
    }

    if (!candidates.length) {
      const anchors = Array.from(document.querySelectorAll("section, article, .question, div"))
        .filter((el) => {
          if (el.closest && el.closest(`#${PANEL_ID}`)) return false;
          const t = el.innerText || el.textContent || "";
          return /specification game|receipts unlocked/i.test(t) && t.length < 50000;
        })
        .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
      for (const anchor of anchors.slice(0, 5)) {
        anchor.querySelectorAll(selector).forEach((el) => {
          if (isElementVisible(el)) candidates.push(el);
        });
        if (candidates.length) break;
      }
    }

    if (!candidates.length) {
      document.querySelectorAll(selector).forEach((el) => {
        if (isElementVisible(el)) candidates.push(el);
      });
    }
    if (!candidates.length) return null;

    const textareas = candidates.filter((el) => el.tagName === "TEXTAREA" || el.isContentEditable);
    const pool = textareas.length ? textareas : candidates;
    return pool[pool.length - 1];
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

  function findQ5ChatSendButton(inputEl) {
    if (!inputEl) return null;
    let scope = inputEl.closest("form, [class*='chat' i], [id*='chat' i], section, article, div");
    for (let depth = 0; depth < 5 && scope; depth++) {
      const buttons = Array.from(scope.querySelectorAll("button, [role='button'], input[type='submit']"));
      const filtered = buttons.filter((btn) => {
        if (btn.closest && btn.closest(`#${PANEL_ID}`)) return false;
        if (!isElementVisible(btn)) return false;
        const label = (
          (btn.innerText || btn.value || btn.getAttribute("aria-label") || btn.title || "") + ""
        ).trim();
        if (/check|save|submit answer|grade/i.test(label)) return false;
        return /send|ask|chat|message|submit|→|➤|➜|↵/i.test(label) || btn.type === "submit";
      });
      if (filtered.length) {
        const preferred = filtered.find((btn) =>
          /send|ask|message|→|➤|➜|↵/i.test(
            (btn.innerText || btn.value || btn.getAttribute("aria-label") || "") + ""
          )
        );
        return preferred || filtered[filtered.length - 1];
      }
      scope = scope.parentElement;
    }
    return null;
  }

  async function sendQ5Prompt(prompt) {
    if (typeof document === "undefined") return { sent: false, copied: false };
    const inputEl = findQ5ChatInput();
    if (!inputEl) {
      const copied = await copyText(prompt);
      return { sent: false, copied };
    }
    inputEl.focus();
    setNativeInputValue(inputEl, prompt);
    const sendBtn = findQ5ChatSendButton(inputEl);
    if (sendBtn) {
      sendBtn.click();
      return { sent: true, copied: false };
    }
    const enterOpts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    inputEl.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
    inputEl.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
    inputEl.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
    return { sent: true, copied: false, via: "enter" };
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
    version: "1.0.0",
    extractContext,
    solveQ1,
    solveQ2,
    solveQ3,
    solveQ4,
    solveQ5,
    Q5_PROMPTS,
    sendQ5Prompt,
    solveQ6,
    solveQ7,
    solveQ8,
    parseQ4Brief,
    solveQ4Problem,
    verifyMerkleProof,
    bcNextGuess,
    openPanel,
    closePanel,
  };

  window.GA8Helper = api;
  if (typeof document !== "undefined" && document.body) {
    openPanel();
  }
})();
