// logseq-public-gate — read-only public surface over logseqd (8471)
// Whitelist-enforced: only pages marked public:: true or visibility:: public
// are retrievable. No write handlers exist. Binds 127.0.0.1 only.
import http from "node:http";
import fs from "node:fs";

const LOGSEQD = process.env.LOGSEQD_URL || "http://127.0.0.1:8471";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = parseInt(process.env.PORT || "8473", 10);
const WHITELIST_TTL_MS = 15_000;

// ---------- whitelist (public:: true OR visibility:: public) ----------
let wlCache = { at: 0, titles: null };

async function fetchWhitelist() {
  if (wlCache.titles && Date.now() - wlCache.at < WHITELIST_TTL_MS) return wlCache.titles;
  const titles = new Set();
  for (const [key, value] of [["public", "true"], ["visibility", "public"]]) {
    try {
      const res = await fetch(
        `${LOGSEQD}/property?key=${encodeURIComponent(key)}&value=${encodeURIComponent(value)}&scope=page`
      );
      if (!res.ok) continue;
      const data = await res.json();
      for (const r of data.results || []) {
        if (r["page/title"]) titles.add(r["page/title"]);
      }
    } catch {
      /* logseqd down or partial — skip this key */
    }
  }
  wlCache = { at: Date.now(), titles };
  return titles;
}

function invalidateWhitelist() {
  wlCache = { at: 0, titles: null };
}

// ---------- helpers ----------
async function logseqdJson(path) {
  const res = await fetch(`${LOGSEQD}${path}`);
  if (!res.ok) throw new Error(`logseqd ${res.status}`);
  return res.json();
}

function mtimeForTitle(title) {
  // Best effort — from whitelist file paths via a fresh lookup is wasteful;
  // derive from graph dir directly using Logseq's ___ slash encoding.
  try {
    const safe = title.replace(/\//g, "___");
    const p = `/root/mxjxn-logseq-notes/pages/${safe}.md`;
    return Math.round(fs.statSync(p).mtimeMs / 1000);
  } catch {
    return null;
  }
}

// Curation attribute, read straight from the file's property zone (lines
// before the first bullet). File-based on purpose: logseqd's index doesn't
// retract removed properties, and this needs to reflect removals instantly.
// Only `position`, `article` and `author` are ever exposed — other
// properties stay behind the gate.
function propForTitle(title, key) {
  try {
    const safe = title.replace(/\//g, "___");
    const p = `/root/mxjxn-logseq-notes/pages/${safe}.md`;
    const head = fs.readFileSync(p, "utf8").slice(0, 2048);
    const zone = head.split(/\n(?=\t?- )/)[0];
    const re = new RegExp("^" + key + "::?\\s*(.+)$", "m"); // Logseq `key::` or YAML `key:`
    const m = zone.match(re);
    const v = m && m[1].trim().replace(/^["']|["']$/g, "");
    return v || null;
  } catch {
    return null;
  }
}

function positionForTitle(title) {
  return propForTitle(title, "position");
}

// `article:: true` opts a public page into mxjxn.com's recent-articles
// section specifically — the reader (notes.mxjxn.com) ignores it.
function articleForTitle(title) {
  return propForTitle(title, "article") === "true";
}

// `author::` names the writer of a page (e.g. Pickles' posts) — exposed so
// the reader can group and byline non-Max authors.
function authorForTitle(title) {
  return propForTitle(title, "author");
}

const REF_RE = /\[\[([^\]\|]+)(?:\|[^\]]*)?\]\]/g;
function extractRefs(blocks) {
  const refs = new Set();
  for (const b of blocks) {
    const c = b["block/content"] || "";
    let m;
    while ((m = REF_RE.exec(c))) refs.add(m[1].trim());
  }
  return [...refs];
}

// ---------- handlers ----------
async function handlePages() {
  const wl = await fetchWhitelist();
  const pages = [...wl].map((title) => {
    const position = positionForTitle(title);
    const author = authorForTitle(title);
    return {
      title,
      mtime: mtimeForTitle(title),
      ...(position ? { position } : {}),
      ...(author ? { author } : {}),
      ...(articleForTitle(title) ? { article: true } : {}),
    };
  });
  pages.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return { count: pages.length, pages };
}

async function handlePage(title) {
  const wl = await fetchWhitelist();
  if (!wl.has(title)) return null; // private or nonexistent — same answer
  const data = await logseqdJson(`/page/${encodeURIComponent(title)}`);
  const refs = extractRefs(data.blocks || []);
  const publicRefs = refs.filter((r) => wl.has(r));
  const author = authorForTitle(title);
  return { title, blocks: data.blocks || [], publicRefs, ...(author ? { author } : {}) };
}

async function handleSearch(q) {
  const wl = await fetchWhitelist();
  const data = await logseqdJson(`/search?q=${encodeURIComponent(q)}`);
  const results = [];
  for (const r of data.results || []) {
    if (!wl.has(r.page)) continue; // filter BEFORE collect — private pages never leave
    results.push({ page: r.page, blocks: (r.blocks || []).slice(0, 3) });
  }
  return { query: q, results, pages: results.length };
}

async function handleRecent(n) {
  const all = await handlePages();
  return { pages: all.pages.slice(0, n) };
}

// ---------- atom feed ----------
// Optional subscribe surface: /public/feed?author=<name> filters the
// whitelist listing by the exposed author property. Whitelist rules apply —
// private pages never appear here.
function xmlEsc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function feedSummary(blocks) {
  for (const b of blocks) {
    const c = String(b["block/content"] || "").trim();
    if (!c || c.startsWith("#") || c.startsWith("```") || /^[\w -]+::/.test(c) || /^-+$/.test(c)) continue;
    return c
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, r, l) => (l || r).trim())
      .replace(/\s+/g, " ")
      .slice(0, 280);
  }
  return "";
}

async function handleFeed(authorFilter) {
  const all = await handlePages();
  let pages = all.pages;
  if (authorFilter) pages = pages.filter((p) => String(p.author || "") === authorFilter);
  pages = pages.slice(0, 20);
  const base = "https://notes.mxjxn.com";
  const items = await Promise.all(pages.map(async (p) => {
    let summary = "";
    try {
      summary = feedSummary((await logseqdJson(`/page/${encodeURIComponent(p.title)}`)).blocks || []);
    } catch { /* upstream hiccup — entry ships without summary */ }
    return { p, summary };
  }));
  const iso = (sec) => new Date((sec || 0) * 1000).toISOString();
  const updated = items.length ? iso(items[0].p.mtime) : new Date(0).toISOString();
  const self = `${base}/api/public/feed${authorFilter ? `?author=${encodeURIComponent(authorFilter)}` : ""}`;
  const entries = items.map(({ p, summary }) => `
  <entry>
    <id>tag:notes.mxjxn.com,2026:${xmlEsc(p.title)}</id>
    <title>${xmlEsc(p.title)}</title>
    <link rel="alternate" type="text/html" href="${base}/p/${encodeURIComponent(p.title)}"/>
    <updated>${iso(p.mtime)}</updated>
    ${p.author ? `<author><name>${xmlEsc(p.author)}</name></author>` : ""}
    <summary>${xmlEsc(summary)}</summary>
  </entry>`).join("");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>${xmlEsc(authorFilter ? `mxjxn / notes — ${authorFilter}` : "mxjxn / notes")}</title>
  <subtitle>public surface of a private graph</subtitle>
  <id>${base}/</id>
  <link rel="self" href="${xmlEsc(self)}"/>
  <link href="${base}/"/>
  <updated>${updated}</updated>
  <generator>logseq-public-gate</generator>${entries}
</feed>
`;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const send = (code, body) => {
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };

  // GET + HEAD only (HEAD handled by Node: headers only, no body). Anything
  // that could write returns 405 — the service stays read-only.
  if (req.method !== "GET" && req.method !== "HEAD") return send(405, { error: "read-only" });

  const url = new URL(req.url, `http://${HOST}`);
  const parts = url.pathname.split("/").filter(Boolean); // ["public", ...]

  if (parts[0] !== "public") return send(404, { error: "not found" });

  try {
    if (parts.length === 2 && parts[1] === "pages") {
      if (url.searchParams.get("invalidate") === "1") invalidateWhitelist();
      return send(200, await handlePages());
    }
    if (parts.length === 2 && parts[1] === "search") {
      const q = url.searchParams.get("q") || "";
      if (!q.trim()) return send(400, { error: "missing q" });
      return send(200, await handleSearch(q.trim()));
    }
    if (parts.length === 2 && parts[1] === "recent") {
      return send(200, await handleRecent(Math.min(parseInt(url.searchParams.get("n") || "10", 10) || 10, 50)));
    }
    if (parts.length === 2 && parts[1] === "feed") {
      const author = (url.searchParams.get("author") || "").trim();
      const xml = await handleFeed(author);
      res.writeHead(200, {
        "Content-Type": "application/atom+xml; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      });
      return res.end(xml);
    }
    if (parts.length >= 2 && parts[1] === "page") {
      const title = decodeURIComponent(parts.slice(2).join("/"));
      if (!title) return send(400, { error: "missing title" });
      const data = await handlePage(title);
      if (!data) return send(404, { error: "not found" });
      return send(200, data);
    }
    return send(404, { error: "not found" });
  } catch (e) {
    if (String(e.message).includes("logseqd")) return send(502, { error: "upstream unavailable" });
    return send(500, { error: "gate error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[gate] listening on ${HOST}:${PORT} — read-only, whitelist-enforced`);
});
