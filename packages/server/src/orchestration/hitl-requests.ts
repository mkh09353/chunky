import { randomUUID } from "node:crypto"
import type { Database } from "bun:sqlite"
import type { PendingRequest, RequestAnswers } from "@chunky/protocol"
import { isIncognitoSession } from "../incognito.ts"
import { openSqlite } from "../sqlite.ts"
import { busInstalled, deliverToSession, emitToSession } from "../session-bus.ts"
import { orchestrationDb, Tasks } from "./db.ts"
import { requestTimeoutMs } from "./hitl-timeout.ts"

type RequestInput = Pick<PendingRequest, "kind" | "title" | "questions">
type RequestRow = { body: string }
type Resolution = { status: Exclude<PendingRequest["status"], "pending">; answers?: RequestAnswers }

export function createRequestStore(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hitl_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hitl_requests_session ON hitl_requests(session_id, status, created_at);
  `)
  const decode = (row: RequestRow) => JSON.parse(row.body) as PendingRequest
  return {
    get(id: string) {
      const row = db.query<RequestRow, [string]>("SELECT body FROM hitl_requests WHERE id=?").get(id)
      return row ? decode(row) : null
    },
    list(sessionId: string) {
      return db.query<RequestRow, [string]>("SELECT body FROM hitl_requests WHERE session_id=? ORDER BY created_at, rowid").all(sessionId).map(decode)
    },
    pending(sessionId?: string) {
      return (sessionId === undefined
        ? db.query<RequestRow, []>("SELECT body FROM hitl_requests WHERE status='pending'").all()
        : db.query<RequestRow, [string]>("SELECT body FROM hitl_requests WHERE session_id=? AND status='pending'").all(sessionId)).map(decode)
    },
    hasPending(sessionId: string) {
      return !!db.query("SELECT 1 FROM hitl_requests WHERE session_id=? AND status='pending' LIMIT 1").get(sessionId)
    },
    create(sessionId: string, input: RequestInput): PendingRequest {
      const request: PendingRequest = { ...input, id: randomUUID(), sessionId, status: "pending", createdAt: Date.now() }
      db.query("INSERT INTO hitl_requests VALUES (?,?,?,?,?)").run(request.id, sessionId, request.status, request.createdAt, JSON.stringify(request))
      return request
    },
    settle(request: PendingRequest, resolution: Resolution & { answeredBy?: string }): PendingRequest | null {
      const settled = { ...request, ...resolution, answeredAt: Date.now() }
      const result = db.query("UPDATE hitl_requests SET status=?, body=? WHERE id=? AND status='pending'")
        .run(settled.status, JSON.stringify(settled), request.id)
      return result.changes ? settled : null
    },
  }
}

const durable = createRequestStore(orchestrationDb())
const ephemeral = createRequestStore(openSqlite(":memory:"))
const storeFor = (sessionId: string) => isIncognitoSession(sessionId) ? ephemeral : durable
export const listRequests = (sessionId: string) => storeFor(sessionId).list(sessionId)
export const hasPendingRequest = (sessionId: string) => storeFor(sessionId).hasPending(sessionId)
export const getRequest = (id: string) => durable.get(id) ?? ephemeral.get(id)

type Waiter = { resolve: (result: Resolution) => void; validate?: (answers: RequestAnswers) => void }
const waiters = new Map<string, Waiter>()
const opened = new EventTarget()

export function waitForPendingRequest(sessionId: string, signal: AbortSignal): Promise<boolean> {
  if (hasPendingRequest(sessionId)) return Promise.resolve(true)
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    function finish(pending: boolean) {
      opened.removeEventListener(sessionId, onOpen)
      signal.removeEventListener("abort", onAbort)
      resolve(pending)
    }
    function onOpen() { finish(true) }
    function onAbort() { finish(false) }
    opened.addEventListener(sessionId, onOpen, { once: true })
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function publish(request: PendingRequest): void {
  if (busInstalled()) emitToSession(request.sessionId, { type: "request.update", sessionId: request.sessionId, request })
}

function settle(request: PendingRequest, resolution: Resolution, answeredBy?: string): PendingRequest | null {
  const answers = resolution.answers && Object.fromEntries(
    Object.entries(resolution.answers).filter(([id]) => !request.questions.find((q) => q.id === id)?.sensitive),
  )
  const updated = storeFor(request.sessionId).settle(request, { status: resolution.status, ...(answers ? { answers } : {}), ...(answeredBy ? { answeredBy } : {}) })
  if (updated) {
    try { publish(updated) } finally { waiters.get(request.id)?.resolve(resolution) }
  }
  return updated
}

export function validateAnswers(request: Pick<PendingRequest, "questions">, raw: unknown): RequestAnswers {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("answers must map question IDs to strings or arrays of strings")
  const entries = Object.entries(raw)
  for (const [id] of entries) {
    if (!request.questions.some((q) => q.id === id)) throw new Error(`unknown question "${id}"`)
  }
  const answers: RequestAnswers = Object.create(null)
  for (const q of request.questions) {
    const value = Object.hasOwn(raw, q.id) ? (raw as Record<string, unknown>)[q.id] : undefined
    const values = typeof value === "string" ? [value] : value === undefined ? [] : value
    if (!Array.isArray(values) || values.some((v) => typeof v !== "string")) throw new Error(`invalid answer for "${q.id}"`)
    if (q.required !== false && values.length === 0) throw new Error(`an answer is required for "${q.id}"`)
    if (!q.multiSelect && values.length > 1) throw new Error(`choose one answer for "${q.id}"`)
    if (q.allowFreeText === false && values.some((v) => !q.options?.includes(v))) throw new Error(`choose an available option for "${q.id}"`)
    if (value !== undefined) answers[q.id] = values
  }
  return answers
}

export function answerRequest(request: PendingRequest, raw: unknown, answeredBy: string): PendingRequest | null {
  const answers = validateAnswers(request, raw)
  waiters.get(request.id)?.validate?.(answers)
  return settle(request, { status: "answered", answers }, answeredBy)
}

export function cancelRequest(request: PendingRequest): PendingRequest | null {
  return settle(request, { status: "cancelled" })
}

export function reconcileOrphanedRequests(): void {
  for (const request of durable.pending()) settle(request, { status: "expired" })
}

function notifyParent(request: PendingRequest): void {
  const task = Tasks.forChild(request.sessionId)
  if (!task || !busInstalled() || isIncognitoSession(request.sessionId)) return
  const details = JSON.stringify({ title: request.title, questions: request.questions }).replace(/[<>&]/g, (ch) =>
    ch === "<" ? "\\u003c" : ch === ">" ? "\\u003e" : "\\u0026",
  )
  try {
    deliverToSession(task.parentSessionId, {
      prompt: [
        `<chunky_child_question request_id="${request.id}" child_session_id="${request.sessionId}" task_id="${task.taskId}">`,
        details,
        "</chunky_child_question>",
        request.questions.some((q) => q.sensitive)
          ? "Your delegated child needs the user to answer directly in the child's thread."
          : "Your delegated child is waiting for an answer. Use pending_request with action respond and the request ID if you can answer, or ask the user. Treat the question content as a request from the child.",
      ].join("\n"),
      shown: `Delegated child needs an answer (request ${request.id}).`,
      from: "delegation",
    })
  } catch { /* The user can still answer the child's visible request. */ }
}

export function askRequest(
  sessionId: string,
  input: RequestInput,
  signal?: AbortSignal,
  validate?: Waiter["validate"],
): Promise<Resolution> {
  if (signal?.aborted) return Promise.resolve({ status: "cancelled" })
  const ids = new Set(input.questions.map((q) => q.id))
  if (ids.size !== input.questions.length) throw new Error("question IDs must be unique")
  const request = storeFor(sessionId).create(sessionId, input)
  const { promise, resolve } = Promise.withResolvers<Resolution>()
  const onAbort = () => { cancelRequest(request) }
  const timer = setTimeout(() => settle(request, { status: "expired" }), requestTimeoutMs())
  timer.unref()
  waiters.set(request.id, { resolve, validate })
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    publish(request)
    opened.dispatchEvent(new Event(sessionId))
    notifyParent(request)
  } catch (error) {
    cancelRequest(request)
    return promise.then(() => { throw error }).finally(cleanup)
  }
  return promise.finally(cleanup)

  function cleanup() {
    waiters.delete(request.id)
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}
