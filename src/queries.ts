import type { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { aliasTerms } from "./synonyms.js";
import { fuzzyPrefixTerms } from "./fuzzy.js";

// realpath() is a syscall per call, and attachTopEditedPaths runs it once per
// file_touches ROW — a heavy hit set repeats the same few hundred paths several
// times over. Memoizing collapses that to one syscall per distinct path, which
// matters on a cold metadata cache where each resolve costs about a millisecond.
const realpathCache = new Map<string, string>();

function canonicalize(p: string): string {
  const cached = realpathCache.get(p);
  if (cached !== undefined) return cached;
  let resolved: string;
  try {
    resolved = realpathSync(p);
  } catch {
    resolved = p;
  }
  realpathCache.set(p, resolved);
  return resolved;
}

// Per-hit provenance: WHY this result surfaced. Additive, in-memory only — no
// DB schema change. `whyText` is the one-line human citation the model reads
// without parsing the struct.
export interface WhyMatched {
  matchType: "and" | "or"; // query lane; the AND lane also includes OR expansions
  matchedTerms: string[]; // literal query tokens found in this hit
  matchedAliases?: string[]; // observed synonym phrases, without FTS quoting
  matchedPrefixes?: string[]; // observed fuzzy prefixes
  evidenceScope: "returned-text"; // snippets may omit matches; never infer absent terms
  matchField: "summary" | "first_prompt" | "message"; // where the match landed
  projectMatch: boolean; // a query term appears in the project path
  score: number; // raw bm25 / RRF score already computed for ranking
  via?: "alias" | "fuzzy"; // set when the hit came only from an expansion term
}

export interface SearchHit {
  sessionId: string;
  projectPath: string;
  summary: string | null;
  snippet: string;
  role: string;
  score: number;
  client: string;
  why?: WhyMatched;
  whyText?: string;
}

export interface SessionRow {
  id: string;
  projectPath: string;
  summary: string | null;
  firstPrompt: string | null;
  created: string | null;
  modified: string | null;
  gitBranch: string | null;
  messageCount: number | null;
  jsonlPath: string;
  client: string;
  outcome?: string | null;
  score?: number;
  topEditedPaths?: string[];
  why?: WhyMatched;
  whyText?: string;
}

// Bucket a touched file path to the deepest meaningful repo dir under a known src root.
// e.g. ~/src/myrepo/foo/bar.ts -> ~/src/myrepo
// Canonicalize once at module load so symlinked roots collapse to a single bucket prefix.
// Configurable via MOMENTO_SRC_ROOTS (colon-separated). Defaults to ~/src.
//
// Deeper roots are checked first so nested workspaces (e.g. a "projects"
// directory containing many engagements) can register their inner directory
// as a root and have each child bucket as its own repo, rather than every
// path collapsing to the outer parent.
const SRC_ROOTS = (process.env.MOMENTO_SRC_ROOTS
  ? process.env.MOMENTO_SRC_ROOTS.split(":").filter(Boolean)
  : [`${process.env.HOME ?? ""}/src`]
)
  .map(canonicalize)
  .sort((a, b) => b.length - a.length);
function bucketPath(filePath: string): string | null {
  const fullPath = canonicalize(filePath);
  for (const root of SRC_ROOTS) {
    if (!root) continue;
    if (fullPath.startsWith(root + "/")) {
      const rest = fullPath.slice(root.length + 1);
      const repo = rest.split("/")[0];
      // Lowercase the repo segment so case-only variants ("Serval" vs
      // "serval") collapse into one bucket. macOS HFS+ is case-insensitive,
      // so the on-disk identity is the same; only the stored path string
      // differs by which casing the user happened to cd into.
      if (repo) return `${root}/${repo.toLowerCase()}`;
    }
  }
  return null;
}

// Aggregate edit/write activity by repo bucket across the entire index. Used
// by the dashboard's Repos panel to draw one lane per repo. Sessions whose
// edits don't bucket under MOMENTO_SRC_ROOTS (e.g. read-only sessions, or
// edits outside the configured roots) don't contribute — same semantics as
// topEditedPaths. Returns rows already sorted by session count desc.
export interface RepoBucket {
  repo: string;
  sessions: number;
  lastModified: string | null;
}

export function getRepoBreakdown(db: DatabaseSync, limit = 12): RepoBucket[] {
  // Pull (session, file_path, modified) for native write/edit touches, then
  // bucket in JS — SQL can't do the SRC_ROOTS prefix-match cleanly. Volume
  // is bounded by the file_touches table size (a few × number of sessions),
  // which on a 1k-session corpus is ~10k rows; well under the 50ms hook
  // budget the rest of the API targets.
  const rows = db
    .prepare(
      `SELECT ft.session_id AS sid, ft.file_path AS filePath, s.modified
       FROM file_touches ft JOIN sessions s ON s.id = ft.session_id
       WHERE ft.operation IN ('write','edit')
         AND ft.touch_source = 'native'`,
    )
    .all() as { sid: string; filePath: string; modified: string | null }[];

  // bucket -> { sessions: Set<sid>, lastModified: string | null }
  const acc = new Map<string, { sessions: Set<string>; lastModified: string | null }>();
  for (const r of rows) {
    const bucket = bucketPath(r.filePath);
    if (!bucket) continue;
    let entry = acc.get(bucket);
    if (!entry) {
      entry = { sessions: new Set(), lastModified: null };
      acc.set(bucket, entry);
    }
    entry.sessions.add(r.sid);
    if (r.modified && (entry.lastModified === null || r.modified > entry.lastModified)) {
      entry.lastModified = r.modified;
    }
  }
  return [...acc.entries()]
    .map(([repo, e]) => ({ repo, sessions: e.sessions.size, lastModified: e.lastModified }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, Math.max(1, limit));
}

function attachTopEditedPaths(db: DatabaseSync, sessions: SessionRow[]): void {
  if (sessions.length === 0) return;
  const placeholders = sessions.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT session_id AS sessionId, file_path AS filePath
       FROM file_touches
       WHERE session_id IN (${placeholders})
         AND operation IN ('write','edit')
         AND touch_source = 'native'`,
    )
    .all(...sessions.map((s) => s.id)) as unknown as { sessionId: string; filePath: string }[];
  const counts = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const bucket = bucketPath(r.filePath);
    if (!bucket) continue;
    let m = counts.get(r.sessionId);
    if (!m) { m = new Map(); counts.set(r.sessionId, m); }
    m.set(bucket, (m.get(bucket) ?? 0) + 1);
  }
  for (const s of sessions) {
    const m = counts.get(s.id);
    s.topEditedPaths = m
      ? [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([p]) => p)
      : [];
  }
}

const FTS_SAFE = /[^A-Za-z0-9_\s]/g;
// Common English tokens that show up in nearly every session and would force
// AND queries to over-constrain. Matches cli.ts's STOPWORDS list so the
// hook and the MCP tools agree on what counts as a "rare" token.
const FTS_STOPWORDS = new Set([
  "a", "an", "and", "are", "at", "be", "but", "by", "for", "from", "get", "give",
  "how", "i", "if", "in", "is", "it", "its", "me", "my", "of", "on", "or", "our",
  "please", "review", "show", "that", "the", "their", "them", "then", "this", "to",
  "use", "was", "what", "with", "you", "your",
]);

// Upper bound on the terms one FTS query may carry. The OR fallback ranks every
// row matching any term, so its cost grows with the term count: on a 1.5 GB
// index 160 words took 15 s, and a pasted multi-thousand-word prompt ran for
// hours. Queries at or under the cap are passed through untouched.
const parsedMaxQueryTerms = Number(process.env.MOMENTO_MAX_QUERY_TERMS ?? "24");
const MAX_QUERY_TERMS = Number.isFinite(parsedMaxQueryTerms)
  ? Math.max(1, Math.trunc(parsedMaxQueryTerms))
  : 24;

function ftsTokens(q: string): string[] {
  const tokens = q.replace(FTS_SAFE, " ").trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= MAX_QUERY_TERMS) return tokens;
  // Over the cap: keep the first distinct rare terms. Stopwords match nearly
  // every row, so they add cost without adding signal.
  const seen = new Set<string>();
  const rare: string[] = [];
  for (const t of tokens) {
    const key = t.toLowerCase();
    if (t.length <= 1 || FTS_STOPWORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    rare.push(t);
    if (rare.length === MAX_QUERY_TERMS) break;
  }
  return rare.length > 0 ? rare : tokens.slice(0, MAX_QUERY_TERMS);
}

// AND query over rare (non-stopword, >1 char) tokens. Returns empty string
// if no tokens qualify — caller should fall back to OR. The AND query
// guarantees every meaningful token appears at least once in each match,
// which kills the long-tail noise BM25-OR pulls in when one common token
// (like "category" or "api") matches thousands of sessions.
function ftsAndQuery(tokens: string[]): string {
  const rare = tokens.filter((t) => t.length > 1 && !FTS_STOPWORDS.has(t.toLowerCase()));
  return rare.map((t) => `"${t}"`).join(" AND ");
}

// Build the AND and OR FTS queries for a description, folding in deterministic
// synonym aliases (synonyms.ts). Aliases are OR'd in everywhere: into the AND
// query as an alternative clause `(<and>) OR alias...` so a synonym-only match
// still surfaces without loosening the literal AND, and appended to the OR
// fallback. When no synonym group fires, aliasTerms() returns [] and the
// queries are byte-identical to the pre-synonym behavior.
// Rare (indexable) tokens plus the alias/fuzzy expansion terms that the FTS
// queries fold in. Shared by buildFtsQueries and the provenance builder so a
// hit's `why` reflects the exact terms that could have matched it.
function queryTerms(
  tokens: string[],
  rawQuery: string,
): { rare: string[]; aliases: string[]; fuzzy: string[] } {
  const rare = tokens.filter((t) => t.length > 1 && !FTS_STOPWORDS.has(t.toLowerCase()));
  const aliases = aliasTerms(rawQuery);
  // Fuzzy prefix expansion fires only when a single rare token carries the
  // query (e.g. "wwdc27") — the near-miss case with no precision to protect.
  // Multi-token queries are already carried by their other tokens (verified in
  // the recall eval), so broadening them would only add noise.
  const fuzzy = rare.length === 1 ? fuzzyPrefixTerms(rare) : [];
  return { rare, aliases, fuzzy };
}

function buildFtsQueries(tokens: string[], rawQuery: string): { andQ: string; orQ: string } {
  const { aliases, fuzzy } = queryTerms(tokens, rawQuery);
  const extra = [...aliases, ...fuzzy];
  let andQ = ftsAndQuery(tokens);
  if (extra.length > 0) {
    andQ = andQ ? `(${andQ}) OR ${extra.join(" OR ")}` : extra.join(" OR ");
  }
  const orQ = [...tokens.map((t) => `"${t}"`), ...extra].join(" OR ");
  return { andQ, orQ };
}

// Case-insensitive whole-word presence test. Query tokens are already stripped
// to [A-Za-z0-9_] by ftsTokens, so \b is safe.
function textHasTerm(text: string | null | undefined, term: string): boolean {
  if (!text) return false;
  const prefix = term.endsWith("*");
  const literal = (prefix ? term.slice(0, -1) : term).replace(/^"|"$/g, "").replace(/""/g, '"');
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  // FTS snippet() adds brackets around matched tokens, including phrase words.
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}${prefix ? "" : "(?![\\p{L}\\p{N}_])"}`, "iu")
    .test(text.replace(/[\[\]]/g, ""));
}

function termsIn(texts: (string | null | undefined)[], terms: string[]): string[] {
  const joined = texts.filter(Boolean).join("\n");
  return terms.filter((t) => textHasTerm(joined, t));
}

// Build the per-hit `why` block + one-line `whyText` citation from data already
// in hand — no extra DB round-trip. `srcHint` is the winning FTS table for the
// ranked producers ('message' | 'session'); search passes 'message'; the recency
// producer omits it and the field is derived from the returned text.
function explainHit(opts: {
  terms: { rare: string[]; aliases: string[]; fuzzy: string[] };
  matchType: "and" | "or";
  score: number;
  snippet?: string;
  summary?: string | null;
  firstPrompt?: string | null;
  projectPath?: string | null;
  projectFilter?: boolean;
  srcHint?: "message" | "session";
}): { why: WhyMatched; whyText: string } {
  const { rare, aliases, fuzzy } = opts.terms;
  const texts = opts.srcHint === "message" ? [opts.snippet]
    : opts.srcHint === "session" ? [opts.summary, opts.firstPrompt]
    : [opts.snippet, opts.summary, opts.firstPrompt];
  const matchedTerms = termsIn(texts, rare);
  const matchedAliases = termsIn(texts, aliases).map((t) => t.replace(/^"|"$/g, "").replace(/""/g, '"'));
  const matchedPrefixes = termsIn(texts, fuzzy);
  let via: "alias" | "fuzzy" | undefined;
  // If no literal token is visible in the returned text, the hit likely came
  // via an alias/fuzzy expansion — surface that instead of an empty list.
  if (matchedTerms.length === 0) {
    if (matchedAliases.length > 0) {
      via = "alias";
    } else if (matchedPrefixes.length > 0) {
      via = "fuzzy";
    }
  }
  // Never fill missing terms from the lane: aliases are OR'd into the AND
  // query, and a bounded snippet is not the complete matching document.

  // Which field the match landed in.
  let matchField: WhyMatched["matchField"];
  if (opts.srcHint === "message") {
    matchField = "message";
  } else if (opts.srcHint === "session") {
    matchField = termsIn([opts.summary], [...rare, ...aliases, ...fuzzy]).length > 0
      ? "summary"
      : "first_prompt";
  } else if (termsIn([opts.summary], [...rare, ...aliases, ...fuzzy]).length > 0) {
    matchField = "summary";
  } else if (termsIn([opts.firstPrompt], [...rare, ...aliases, ...fuzzy]).length > 0) {
    matchField = "first_prompt";
  } else {
    matchField = "message";
  }

  const projectMatch =
    !!opts.projectFilter || termsIn([opts.projectPath], [...rare, ...aliases, ...fuzzy]).length > 0;

  const why: WhyMatched = {
    matchType: opts.matchType,
    matchedTerms,
    evidenceScope: "returned-text",
    ...(matchedAliases.length ? { matchedAliases } : {}),
    ...(matchedPrefixes.length ? { matchedPrefixes } : {}),
    matchField,
    projectMatch,
    score: opts.score,
    ...(via ? { via } : {}),
  };
  const termList = matchedTerms.length > 0 ? matchedTerms.join(", ") : "none visible";
  const whyText =
    `${opts.matchType.toUpperCase()} query lane; observed terms [${termList}] in ${matchField}` +
    `${matchedAliases.length ? `; aliases [${matchedAliases.join(", ")}]` : ""}` +
    `${matchedPrefixes.length ? `; prefixes [${matchedPrefixes.join(", ")}]` : ""}` +
    `; returned-text evidence; score ${opts.score.toFixed(2)}`;
  return { why, whyText };
}

export function search(
  db: DatabaseSync,
  q: string,
  opts: { limit?: number; projectPath?: string } = {},
): SearchHit[] {
  const limit = opts.limit ?? 20;
  const { orQ: fts } = buildFtsQueries(ftsTokens(q), q);
  if (!fts) return [];
  const sql = `
    SELECT m.session_id AS sessionId, s.project_path AS projectPath, s.summary AS summary,
           snippet(messages_fts, 2, '[', ']', '...', 12) AS snippet,
           m.role AS role,
           bm25(messages_fts) AS score,
           s.client AS client
    FROM messages_fts m JOIN sessions s ON s.id = m.session_id
    WHERE messages_fts MATCH ?
      ${opts.projectPath ? "AND s.project_path = ?" : ""}
    ORDER BY score ASC
    LIMIT ?
  `;
  const params = (opts.projectPath ? [fts, opts.projectPath, limit] : [fts, limit]) as (string | number)[];
  const hits = db.prepare(sql).all(...params) as unknown as SearchHit[];
  // search() runs a single OR query over messages_fts, so every hit matched in
  // the message body via an OR of the query terms.
  const terms = queryTerms(ftsTokens(q), q);
  for (const h of hits) {
    const { why, whyText } = explainHit({
      terms,
      matchType: "or",
      score: h.score,
      snippet: h.snippet,
      summary: h.summary,
      projectPath: h.projectPath,
      projectFilter: !!opts.projectPath,
      srcHint: "message",
    });
    h.why = why;
    h.whyText = whyText;
  }
  return hits;
}

export function getProject(
  db: DatabaseSync,
  projectPath: string,
  client?: string,
): {
  sessions: SessionRow[];
  toolCallCount: number;
  fileTouchCount: number;
} {
  const sessions = (
    client
      ? db
          .prepare(
            `SELECT id, project_path AS projectPath, summary, first_prompt AS firstPrompt,
                    created, modified, git_branch AS gitBranch, message_count AS messageCount, jsonl_path AS jsonlPath, client, outcome
             FROM sessions WHERE project_path = ? AND client = ? ORDER BY modified DESC`,
          )
          .all(projectPath, client)
      : db
          .prepare(
            `SELECT id, project_path AS projectPath, summary, first_prompt AS firstPrompt,
                    created, modified, git_branch AS gitBranch, message_count AS messageCount, jsonl_path AS jsonlPath, client, outcome
             FROM sessions WHERE project_path = ? ORDER BY modified DESC`,
          )
          .all(projectPath)
  ) as unknown as SessionRow[];
  const ids = sessions.map((s) => s.id);
  if (ids.length === 0) return { sessions, toolCallCount: 0, fileTouchCount: 0 };
  const placeholders = ids.map(() => "?").join(",");
  const tc = db
    .prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE session_id IN (${placeholders})`)
    .get(...ids) as { n: number };
  const ft = db
    .prepare(`SELECT COUNT(*) AS n FROM file_touches WHERE session_id IN (${placeholders})`)
    .get(...ids) as { n: number };
  attachTopEditedPaths(db, sessions);
  return { sessions, toolCallCount: tc.n, fileTouchCount: ft.n };
}

// Keyword/BM25 ranking over session summaries and message contents. Despite
// the historical name `findSimilar`, this is keyword overlap, not embedding-
// based similarity — synonyms won't match. See `findByTopic`, the preferred
// name.
export type MatchType = "and" | "or" | "none";

export interface RankedTopicResult {
  hits: SessionRow[];
  matchType: MatchType;
}

type RankedRow = SessionRow & {
  src?: string;
  snip?: string | null;
};

// Two-pass: stricter AND over rare tokens first, OR fallback only if AND
// returns nothing. Callers can trust an "and" match without re-checking raw
// BM25 scores (which are degenerate on small corpora). AND-first is the
// load-bearing fix for the BM25-OR noise problem — without it, every
// long-tail session sharing one common query word pollutes the candidate
// pool. Pattern matches cli.ts's prompt-hook behavior so the MCP tool and
// the hook see the same candidate set on the same query.
export function findByTopicRanked(
  db: DatabaseSync,
  description: string,
  limit = 10,
): RankedTopicResult {
  const tokens = ftsTokens(description);
  if (tokens.length === 0) return { hits: [], matchType: "none" };
  // `src` carries the winning FTS table ('message' vs 'session') to each row so
  // provenance can report which field matched without a second query. We pick
  // the min-score arm per session via ROW_NUMBER instead of MIN(s) so the src
  // label travels with the score.
  // Each FTS arm is capped before the dedupe/rank stage so cost tracks the pool
  // size rather than the size of the match set. A broad OR query matches a large
  // fraction of the corpus, and ranking all of it only to keep `limit` rows made
  // the prompt hook exceed its latency budget. The pool stays well above `limit`
  // because rows collapse to one per session at the `ranked` stage.
  //
  // `snip` carries the highlighted message body of the winning message arm so
  // provenance can extract the literal matched terms (the session arm has no
  // body, so its snip is NULL and matchedTerms come from summary/first_prompt).
  // It stays inside its arm rather than being deferred to the winning rows: an
  // FTS5 auxiliary function is only meaningful in the query that owns the
  // MATCH, and re-looking-up a single rowid afterwards both returns the wrong
  // row and collapses to a full scan. Capping the arm is what makes computing
  // it here affordable.
  // ORDER BY the FTS5 hidden rank column (default bm25), not the computed alias:
  // this enables FTS5's ranked LIMIT path while retaining the same score order.
  const pool = Math.max(400, limit * 40);
  const sql = `
    WITH m AS (
      SELECT session_id AS sid, bm25(messages_fts) AS s, 'message' AS src,
             snippet(messages_fts, 2, '[', ']', '...', 12) AS snip
      FROM messages_fts WHERE messages_fts MATCH ?
      ORDER BY rank LIMIT ${pool}
    ),
    x AS (
      SELECT session_id AS sid, bm25(sessions_fts) * 2 AS s, 'session' AS src, NULL AS snip
      FROM sessions_fts WHERE sessions_fts MATCH ?
      ORDER BY rank LIMIT ${pool}
    ),
    combined AS (SELECT * FROM m UNION ALL SELECT * FROM x),
    ranked AS (
      SELECT sid, s, src, snip,
             ROW_NUMBER() OVER (PARTITION BY sid ORDER BY s ASC) AS rn
      FROM combined
    )
    SELECT s.id, s.project_path AS projectPath, s.summary, s.first_prompt AS firstPrompt,
           s.created, s.modified, s.git_branch AS gitBranch, s.message_count AS messageCount, s.jsonl_path AS jsonlPath,
           s.client AS client, s.outcome AS outcome,
           r.s AS score, r.src AS src, r.snip AS snip
    FROM ranked r JOIN sessions s ON s.id = r.sid
    WHERE r.rn = 1
    ORDER BY r.s ASC
    LIMIT ?
  `;
  const run = (fts: string): RankedRow[] =>
    db.prepare(sql).all(fts, fts, limit) as unknown as RankedRow[];
  const { andQ, orQ } = buildFtsQueries(tokens, description);
  let hits = andQ ? run(andQ) : [];
  let matchType: MatchType = hits.length > 0 ? "and" : "none";
  if (hits.length === 0) {
    if (orQ) {
      hits = run(orQ);
      if (hits.length > 0) matchType = "or";
    }
  }
  if (matchType === "and" || matchType === "or") {
    const terms = queryTerms(tokens, description);
    for (const h of hits) {
      const { why, whyText } = explainHit({
        terms,
        matchType,
        score: h.score ?? 0,
        snippet: h.snip ?? undefined,
        summary: h.summary,
        firstPrompt: h.firstPrompt,
        projectPath: h.projectPath,
        srcHint: h.src === "session" ? "session" : "message",
      });
      h.why = why;
      h.whyText = whyText;
      delete h.src; // internal-only; keep it out of the serialized result
      delete h.snip;
    }
  }
  attachTopEditedPaths(db, hits);
  return { hits, matchType };
}

export function findByTopic(
  db: DatabaseSync,
  description: string,
  limit = 10,
): SessionRow[] {
  return findByTopicRanked(db, description, limit).hits;
}

/** @deprecated Use {@link findByTopic}. Kept for callers that haven't updated yet. */
export const findSimilar = findByTopic;

// Same as findByTopic but adds a recency lane via Reciprocal Rank Fusion.
// RRF fuses multiple ranked lanes: each session's per-lane rank becomes
// 1/(k + rank), summed across lanes. Higher is better (opposite of BM25
// scores). Pattern from graymatter (pkg/memory/recall.go:75-94, MIT) — works
// well when BM25 alone produces ties or near-ties on small corpora.
//
// Weights mirror findByTopic's emphasis: sessions_fts at 2x (summary/prompt
// matches are stronger signal), messages_fts at 1x, recency at 0.4x (a tie-
// breaker, not a primary signal). k=60 is the RRF paper's default.
//
// Candidate cap (CAP_FACTOR * limit, min 30): each BM25 lane only contributes
// its top-N matches to recency_ranked. Without this, every long-tail BM25 hit
// (sessions that share a single common word in passing) enters the recency
// lane, and the most-recent of THOSE wins regardless of relevance. The cap
// is the load-bearing fix for the "find_by_topic_recent surfaces recent-but-
// off-topic sessions on sparse BM25 queries" failure mode observed in the
// May 2026 borrow-validation pass — see project_improvements.md.
export function findByTopicWithRecency(
  db: DatabaseSync,
  description: string,
  limit = 10,
): SessionRow[] {
  const tokens = ftsTokens(description);
  if (tokens.length === 0) return [];
  const cap = Math.max(30, limit * 3);
  const sql = `
    WITH msg_ranked AS (
      SELECT session_id AS sid,
             ROW_NUMBER() OVER (ORDER BY bm25(messages_fts)) AS rnk
      FROM messages_fts WHERE messages_fts MATCH ?
    ),
    sess_ranked AS (
      SELECT session_id AS sid,
             ROW_NUMBER() OVER (ORDER BY bm25(sessions_fts)) AS rnk
      FROM sessions_fts WHERE sessions_fts MATCH ?
    ),
    candidates AS (
      -- Cap each lane to top-N so recency can't drag in low-confidence
      -- matches. Sessions outside the cap never enter the recency lane and
      -- never contribute to RRF — they're not relevant enough to consider.
      SELECT sid FROM msg_ranked WHERE rnk <= ?
      UNION
      SELECT sid FROM sess_ranked WHERE rnk <= ?
    ),
    recency_ranked AS (
      SELECT s.id AS sid,
             ROW_NUMBER() OVER (ORDER BY s.modified DESC) AS rnk
      FROM sessions s JOIN candidates c ON c.sid = s.id
    ),
    fused AS (
      SELECT sid, 1.0 / (60.0 + rnk) AS contrib FROM msg_ranked WHERE rnk <= ?
      UNION ALL
      SELECT sid, 2.0 / (60.0 + rnk) AS contrib FROM sess_ranked WHERE rnk <= ?
      UNION ALL
      SELECT sid, 0.4 / (60.0 + rnk) AS contrib FROM recency_ranked
    ),
    scored AS (SELECT sid, SUM(contrib) AS rrf FROM fused GROUP BY sid)
    SELECT s.id, s.project_path AS projectPath, s.summary, s.first_prompt AS firstPrompt,
           s.created, s.modified, s.git_branch AS gitBranch, s.message_count AS messageCount,
           s.jsonl_path AS jsonlPath, s.client AS client, s.outcome AS outcome,
           scored.rrf AS score
    FROM scored JOIN sessions s ON s.id = scored.sid
    ORDER BY scored.rrf DESC
    LIMIT ?
  `;
  const run = (fts: string): SessionRow[] =>
    db.prepare(sql).all(fts, fts, cap, cap, cap, cap, limit) as unknown as SessionRow[];

  // AND-first matches findByTopic so the BM25 candidate pool is already
  // clean — RRF is then purely a relevance/recency tiebreaker, not a noise
  // ranker. The cap stays as defense-in-depth for OR-fallback cases.
  let sessions: SessionRow[] = [];
  const { andQ, orQ } = buildFtsQueries(tokens, description);
  let matchType: "and" | "or" = "and";
  if (andQ) sessions = run(andQ);
  if (sessions.length === 0) {
    if (orQ) {
      sessions = run(orQ);
      matchType = "or";
    }
  }
  // RRF fuses lanes, so the winning field is ambiguous — explainHit derives it
  // from the returned summary/first_prompt text, defaulting to "message".
  const terms = queryTerms(tokens, description);
  for (const h of sessions) {
    const { why, whyText } = explainHit({
      terms,
      matchType,
      score: h.score ?? 0,
      summary: h.summary,
      firstPrompt: h.firstPrompt,
      projectPath: h.projectPath,
    });
    h.why = why;
    h.whyText = whyText;
  }
  attachTopEditedPaths(db, sessions);
  return sessions;
}

export function getRecent(
  db: DatabaseSync,
  n = 20,
  projectPath?: string,
  client?: string,
): SessionRow[] {
  // Filter in SQL (not post-LIMIT) so `n` means "n matching sessions" when
  // scoped by client/project — otherwise a Codex-heavy index starves Cursor.
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (projectPath) {
    where.push("project_path = ?");
    params.push(projectPath);
  }
  if (client) {
    where.push("client = ?");
    params.push(client);
  }
  params.push(n);
  const sql = `
    SELECT id, project_path AS projectPath, summary, first_prompt AS firstPrompt,
           created, modified, git_branch AS gitBranch, message_count AS messageCount, jsonl_path AS jsonlPath, client, outcome
    FROM sessions
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY modified DESC
    LIMIT ?
  `;
  const sessions = db.prepare(sql).all(...params) as unknown as SessionRow[];
  attachTopEditedPaths(db, sessions);
  return sessions;
}

export function getRecentByEditedPath(
  db: DatabaseSync,
  path: string,
  n = 20,
): SessionRow[] {
  // Find sessions that have at least one write/edit touch under `path` (prefix match),
  // then return them ordered by most recently modified, with topEditedPaths attached.
  // Canonicalize so e.g. ~/src/foo matches stored /abs/path/src/foo.
  const like = `${canonicalize(path)}%`;
  const sessions = db
    .prepare(
      `SELECT s.id, s.project_path AS projectPath, s.summary, s.first_prompt AS firstPrompt,
              s.created, s.modified, s.git_branch AS gitBranch, s.message_count AS messageCount,
              s.jsonl_path AS jsonlPath, s.client AS client
       FROM sessions s
       WHERE s.id IN (
         SELECT DISTINCT session_id FROM file_touches
         WHERE operation IN ('write','edit')
           AND touch_source = 'native'
           AND file_path LIKE ?
       )
       ORDER BY s.modified DESC
       LIMIT ?`,
    )
    .all(like, n) as unknown as SessionRow[];
  attachTopEditedPaths(db, sessions);
  return sessions;
}

// Sessions whose turn classification includes at least one turn of the given
// category. Returns rows ordered by most-recent-matching-turn DESC so the
// caller sees the freshest debugging/feature/etc. work first. The category
// dimension is per-turn (codeburn-style); a session can match multiple
// categories.
//
// `minTurns` lets the caller require that the category showed up more than
// once in the session (default 1) — useful when you want a session that
// actually was about that category, not one that brushed it.
export function findByCategory(
  db: DatabaseSync,
  category: string,
  opts: { limit?: number; projectPath?: string; minTurns?: number } = {},
): SessionRow[] {
  const limit = opts.limit ?? 20;
  const minTurns = Math.max(1, opts.minTurns ?? 1);
  // GROUP BY + HAVING gives us both the count filter and the per-session
  // last-matching-turn for ordering. JOIN-then-aggregate beats two round
  // trips since turn_categories is indexed on (category) and the join key
  // (session_id) is the sessions PK.
  const sql = `
    SELECT s.id, s.project_path AS projectPath, s.summary, s.first_prompt AS firstPrompt,
           s.created, s.modified, s.git_branch AS gitBranch, s.message_count AS messageCount,
           s.jsonl_path AS jsonlPath, s.client AS client,
           MAX(tc.timestamp) AS lastMatch,
           COUNT(*) AS matchingTurns
    FROM turn_categories tc JOIN sessions s ON s.id = tc.session_id
    WHERE tc.category = ?
      ${opts.projectPath ? "AND s.project_path = ?" : ""}
    GROUP BY s.id
    HAVING matchingTurns >= ?
    ORDER BY lastMatch DESC
    LIMIT ?
  `;
  const params = (opts.projectPath
    ? [category, opts.projectPath, minTurns, limit]
    : [category, minTurns, limit]) as (string | number)[];
  const sessions = db.prepare(sql).all(...params) as unknown as SessionRow[];
  attachTopEditedPaths(db, sessions);
  return sessions;
}

// Per-session breakdown: how many turns of each category. Useful to surface
// the session's "shape" alongside its summary.
export function sessionCategoryBreakdown(
  db: DatabaseSync,
  sessionId: string,
): { category: string; turns: number }[] {
  return db
    .prepare(
      `SELECT category, COUNT(*) AS turns
       FROM turn_categories
       WHERE session_id = ?
       GROUP BY category
       ORDER BY turns DESC`,
    )
    .all(sessionId) as unknown as { category: string; turns: number }[];
}

export function filesTouched(
  db: DatabaseSync,
  pattern: string,
): {
  sessionId: string;
  filePath: string;
  operation: string;
  source: string;
  projectPath: string;
  summary: string | null;
}[] {
  const like = pattern.includes("%") ? pattern : `%${pattern}%`;
  return db
    .prepare(
      `SELECT DISTINCT ft.session_id AS sessionId, ft.file_path AS filePath, ft.operation,
              ft.touch_source AS source,
              s.project_path AS projectPath, s.summary
       FROM file_touches ft JOIN sessions s ON s.id = ft.session_id
       WHERE ft.file_path LIKE ?
       ORDER BY ft.timestamp DESC
       LIMIT 100`,
    )
    .all(like) as unknown as {
    sessionId: string;
    filePath: string;
    operation: string;
    source: string;
    projectPath: string;
    summary: string | null;
  }[];
}
