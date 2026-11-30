// Thread search + thread read. An FTS5 index (orchestration/db.ts) over every
// durable session's title, user messages, and assistant answers. The index is
// maintained incrementally: whenever a run settles we fold in the events
// appended since the last index pass, and a search first catches up any
// sessions that changed while nobody was looking (bounded per call).
import type { AgentEvent, ThreadSearchHit } from "@chunky/protocol"
import { Store } from "../store.ts"
import { isIncognitoSession } from "../incognito.ts"
import { orchestrationDb, Personas, Tasks } from "./db.ts"

const db = orchestrationDb()
const MAX_BODY_CHARS = 400_000
const CATCHUP_BUDGET_MS = 1_500

type Assembled = { text: string; lastSeq: number }

/** Fold events into plain searchable text: user turns + assistant answers + tool names. */
function assemble(events: Array<{ seq: number; event: AgentEvent }>): Assembled {
  const parts: string[] = []
  let assistant = ""
  let lastSeq = -1
  for (const { seq, event } of events) {
    lastSeq = seq
    const ev = event as any
    switch (ev.type) {
      case "message.user":
        if (typeof ev.text === "string" && ev.text.trim()) parts.push(`user: ${ev.text}`)
        break
      case "message.start":
        assistant = ""
        break
      case "message.delta":
        if (typeof ev.text === "string") assistant += ev.text
        break
      case "message.end":
        if (assistant.trim()) parts.push(`assistant: ${assistant}`)
        assistant = ""
        break
      case "tool.start":
        if (typeof ev.name === "string") parts.push(`tool ${ev.name}`)
        break
      case "task.update":
        if (ev.task?.title) parts.push(`task ${ev.task.title}`)
        break
    }
  }
  if (assistant.trim()) parts.push(`assistant: ${assistant}`)
  return { text: parts.join("\n"), lastSeq }
}

/** Bring one session's index row up to date. Cheap when nothing changed. */
export function indexSession(sessionId: string): void {
  if (isIncognitoSession(sessionId)) return
  const summary = Store.liveSummary(sessionId)
  if (!summary) return
  const state = db.query("SELECT indexed_seq FROM thread_search_state WHERE session_id=?").get(sessionId) as { indexed_seq: number } | null
  const from = state ? state.indexed_seq + 1 : 0
  const fresh = Store.historyFromSeq(sessionId, from)
  const existing = db.query("SELECT rowid, body FROM thread_search WHERE session_id=?").get(sessionId) as { rowid: number; body: string } | null
  if (!fresh.length && existing) {
    // Title may still have changed.
    db.query("UPDATE thread_search SET title=? WHERE rowid=?").run(summary.title, existing.rowid)
    return
  }
  const { text, lastSeq } = assemble(fresh)
  let body = existing ? (text ? `${existing.body}\n${text}` : existing.body) : text
  if (body.length > MAX_BODY_CHARS) body = body.slice(body.length - MAX_BODY_CHARS)
  db.transaction(() => {
    if (existing) db.query("DELETE FROM thread_search WHERE rowid=?").run(existing.rowid)
    db.query("INSERT INTO thread_search (session_id, title, body) VALUES (?,?,?)").run(sessionId, summary.title, body)
    db.query(
      `INSERT INTO thread_search_state (session_id, indexed_seq, indexed_at) VALUES (?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET indexed_seq=excluded.indexed_seq, indexed_at=excluded.indexed_at`,
    ).run(sessionId, Math.max(lastSeq, from - 1), Date.now())
  })()
}

/** Index sessions whose activity is newer than their index pass. */
export function catchUpIndex(budgetMs = CATCHUP_BUDGET_MS): number {
  const started = Date.now()
  const stale = db.query(
    `SELECT s.id AS id FROM sessions s LEFT JOIN thread_search_state t ON t.session_id = s.id
     WHERE t.session_id IS NULL OR s.last_activity > t.indexed_at
     ORDER BY s.last_activity DESC LIMIT 400`,
  ).all() as Array<{ id: string }>
  let n = 0
  for (const { id } of stale) {
    try { indexSession(id) } catch { /* a malformed row must not break search */ }
    n++
    if (Date.now() - started > budgetMs) break
  }
  return n
}

/** Turn free text into a safe FTS5 query: every token quoted + prefix-matched. */
export function ftsQuery(input: string, mode: "and" | "or" = "and"): string | null {
  const tokens = input.toLowerCase().match(/[\p{L}\p{N}_][\p{L}\p{N}_.\-/]*/gu) ?? []
  const cleaned = tokens.map((t) => t.replace(/"/g, "")).filter((t) => t.length > 0).slice(0, 16)
  if (!cleaned.length) return null
  return cleaned.map((t) => `"${t}"*`).join(mode === "and" ? " " : " OR ")
}

export interface SearchOptions {
  limit?: number
  workspace?: string
  excludeSessionId?: string
}

export function searchThreads(query: string, options: SearchOptions = {}): ThreadSearchHit[] {
  catchUpIndex()
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100))
  const run = (q: string) => db.query(
    `SELECT session_id, snippet(thread_search, 2, '«', '»', '…', 24) AS snip, bm25(thread_search, 0.0, 4.0, 1.0) AS score
     FROM thread_search WHERE thread_search MATCH ? ORDER BY score LIMIT ?`,
  ).all(q, limit * 3) as Array<{ session_id: string; snip: string; score: number }>
  const and = ftsQuery(query, "and")
  if (!and) return []
  let rows = run(and)
  if (!rows.length) {
    const or = ftsQuery(query, "or")
    if (or && or !== and) rows = run(or)
  }
  const personas = Personas.sessionAssignments()
  const links = Tasks.parentLinks()
  const hits: ThreadSearchHit[] = []
  for (const row of rows) {
    if (row.session_id === options.excludeSessionId) continue
    const summary = Store.summary(row.session_id)
    if (!summary) continue
    if (options.workspace && summary.workspace !== options.workspace) continue
    const pinned = Store.pinnedSelectionOf(row.session_id)
    const link = links.get(row.session_id)
    hits.push({
      sessionId: row.session_id,
      title: summary.title,
      snippet: row.snip,
      workspace: summary.workspace ?? null,
      lastActivity: summary.lastActivity,
      ...(pinned?.provider ? { provider: pinned.provider } : {}),
      ...(personas.get(row.session_id) ? { personaId: personas.get(row.session_id) } : {}),
      ...(link ? { parentSessionId: link.parentSessionId } : {}),
    })
    if (hits.length >= limit) break
  }
  return hits
}

export interface ThreadReadOptions {
  /** Return only events with seq > afterSeq (incremental reads). */
  afterSeq?: number
  /** Cap on returned characters (tail is kept). */
  maxChars?: number
  includeTools?: boolean
}

export interface ThreadReadResult {
  sessionId: string
  title: string
  text: string
  lastSeq: number
  truncated: boolean
  running: boolean
}

/** A readable transcript of one session (main thread), optionally incremental. */
export function readThread(sessionId: string, running: boolean, options: ThreadReadOptions = {}): ThreadReadResult | null {
  const summary = Store.summary(sessionId)
  if (!summary) return null
  const events = Store.historyFromSeq(sessionId, (options.afterSeq ?? -1) + 1)
  const lines: string[] = []
  let assistant = ""
  let lastSeq = options.afterSeq ?? -1
  const flush = () => { if (assistant.trim()) lines.push(`assistant: ${assistant.trim()}`); assistant = "" }
  for (const { seq, event } of events) {
    lastSeq = seq
    const ev = event as any
    if (ev.threadId) continue
    if (ev.type === "message.user") { flush(); lines.push(`${ev.from ? `user (from ${ev.from})` : "user"}: ${ev.text}`) }
    else if (ev.type === "message.start") assistant = ""
    else if (ev.type === "message.delta") assistant += ev.text ?? ""
    else if (ev.type === "message.end") flush()
    else if (ev.type === "tool.start" && options.includeTools) { flush(); lines.push(`tool ${ev.name} ${JSON.stringify(ev.input ?? {}).slice(0, 300)}`) }
    else if (ev.type === "tool.end" && options.includeTools) lines.push(`  → ${ev.ok ? "ok" : "error"}: ${String(ev.output ?? "").slice(0, 400)}`)
    else if (ev.type === "task.update") lines.push(`[task ${ev.task.taskId.slice(0, 8)} ${ev.task.status}: ${ev.task.title}]`)
    else if (event.type === "request.update") {
      flush()
      lines.push(`[request ${event.request.id} ${event.request.status}]`)
    }
    else if (ev.type === "error") lines.push(`[error: ${ev.message}]`)
  }
  flush()
  let text = lines.join("\n")
  const max = options.maxChars ?? 20_000
  const truncated = text.length > max
  if (truncated) text = `…(earlier transcript truncated)\n${text.slice(text.length - max)}`
  return { sessionId, title: summary.title, text, lastSeq, truncated, running }
}
