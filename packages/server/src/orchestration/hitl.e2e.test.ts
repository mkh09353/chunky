import { afterAll, beforeAll, expect, test } from "bun:test"
import type { PendingRequest, QueueEntry } from "@chunky/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { reserveIntegrationServer } from "../test-server.ts"

const token = "hitl-test-token"
const server = reserveIntegrationServer({
  prefix: "chunky-hitl-", port: 4631,
  env: { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1", CHUNKY_REQUEST_TIMEOUT_MS: "4500" },
})
writeFileSync(join(server.root, "settings.json"), JSON.stringify({ serverToken: token, provider: "fake-harness", onboardedAt: Date.now() }))
beforeAll(async () => { await server.start() })
afterAll(async () => { await server.stop() })

async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(server.baseUrl + path, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text}`)
  return (text ? JSON.parse(text) : null) as T
}

async function until<T>(probe: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + 8_000
  do {
    const result = await probe()
    if (result) return result
    await Bun.sleep(40)
  } while (Date.now() < end)
  throw new Error("condition did not become true")
}

const session = async () => (await api<{ sessionId: string }>("/api/sessions", "POST", { repositoryScope: "none" })).sessionId
const send = (id: string, text: string, delivery?: string) => api(`/api/sessions/${id}/messages`, "POST", { text, delivery })
const requests = async (id: string) => (await api<{ requests: PendingRequest[] }>(`/api/sessions/${id}/requests`)).requests
const queue = async (id: string) => (await api<{ entries: QueueEntry[] }>(`/api/sessions/${id}/queue`)).entries
const transcript = async (id: string) => (await api<{ text: string }>(`/api/sessions/${id}/transcript?tools=1`)).text
const ask = { kind: "question", questions: [{ id: "choice", prompt: "Which test answer?", allowFreeText: true }] }
const mcp = (name: string, input: object) => `MCP ${name} ${JSON.stringify(input)}`

test("a child question releases a waiting parent, wakes it, and resumes after its answer", async () => {
  const parent = await session()
  await send(parent, mcp("delegate_task", { task: `ASK ${JSON.stringify(ask)}\nchild follow-up`, provider: "fake-harness", mode: "wait" }))
  const child = await until(async () => (await api(`/api/sessions/${parent}/tasks`)).tasks[0]?.childSessionId as string | undefined)
  const answered = await until(async () => (await requests(child)).find((r) => r.status === "answered"))
  expect(answered.answeredBy).toBe(parent)
  expect(answered.answers).toEqual({ choice: ["parent test answer"] })
  const finished = await until(async () => {
    const task = (await api(`/api/sessions/${parent}/tasks`)).tasks[0]
    return task?.status === "completed" ? task : undefined
  })
  expect(finished.result).toContain("parent test answer")
  expect(await transcript(parent)).toContain("Delegated child needs an answer")
}, 10_000)

test("a user can answer an MCP ask_user request and unrelated agents cannot answer it", async () => {
  const id = await session()
  await send(id, mcp("ask_user", { questions: ask.questions }))
  const pending = await until(async () => (await requests(id)).find((r) => r.status === "pending"))
  const row = (await api("/api/sessions?scope=none")).sessions.find((s: any) => s.sessionId === id)
  expect(row.hasPendingRequest).toBe(true)
  const outsider = await session()
  await send(outsider, mcp("pending_request", { action: "respond", request_id: pending.id, answers: { choice: "outsider" } }))
  await until(async () => (await transcript(outsider)).includes("unknown request"))
  const { request } = await api(`/api/requests/${pending.id}/answer`, "POST", { answers: { choice: "user test answer" } })
  expect(request.answeredBy).toBe("user")
  await until(async () => (await transcript(id)).includes("user test answer"))
  const history = await api(`/api/sessions/${id}/history`)
  const events = history.events.map((row: any) => row.event)
  expect(events.filter((ev: any) => ev.type === "request.update").map((ev: any) => ev.request.status)).toEqual(["pending", "answered"])
  expect((await api("/api/sessions?scope=none")).sessions.find((s: any) => s.sessionId === id).hasPendingRequest).toBeUndefined()
}, 10_000)

test("a user can cancel an open native harness request", async () => {
  const id = await session()
  await send(id, `ASK ${JSON.stringify(ask)}\ncontinue after cancel`)
  const pending = await until(async () => (await requests(id)).find((r) => r.status === "pending"))
  const { request } = await api(`/api/requests/${pending.id}/cancel`, "POST")
  expect(request.status).toBe("cancelled")
  await until(async () => (await transcript(id)).includes('"status":"cancelled"'))
})

test("unanswered requests expire and release the waiting turn", async () => {
  const id = await session()
  await send(id, `ASK ${JSON.stringify(ask)}\ncontinue after timeout`)
  const request = await until(async () => (await requests(id)).find((r) => r.status === "expired"))
  expect(request.answers).toBeUndefined()
  await until(async () => (await transcript(id)).includes('"status":"expired"'))
}, 10_000)

test("user and agent steering both inject into the active harness turn", async () => {
  const id = await session()
  const sender = await session()
  await send(id, "FAKE_DELAY_MS=1400 active")
  // The status event is emitted just before the harness acquires the turn.
  await until(async () => (await api("/api/sessions?scope=none")).sessions.find((s: any) => s.sessionId === id)?.running)
  await Bun.sleep(80)
  await send(id, "user steer", "steer")
  await send(id, "promoted steer", "queue")
  const [queued] = await queue(id)
  await send(sender, [
    mcp("thread_send", { session_id: id, message: "agent steer", mode: "steer" }),
    mcp("thread_queue", { session_id: id, entry_id: queued!.id, action: "promote" }),
  ].join("\n"))
  await until(async () => {
    const text = await transcript(sender)
    return text.includes("(steered)") && text.includes('"outcome":"promoted"')
  })
  const text = await until(async () => {
    const text = await transcript(id)
    return text.includes("steered: user steer") && text.includes("agent steer") && text.includes("promoted steer") ? text : false
  })
  expect(text).not.toContain("echo(turn 2)")
}, 10_000)

test("queue tool and REST edits/reorders determine drain order", async () => {
  const id = await session()
  const sender = await session()
  await send(id, "FAKE_DELAY_MS=2000 hold")
  await send(id, "first", "queue")
  await send(id, "second", "queue")
  const [first, second] = await queue(id)
  expect(first?.shown).toBe("first")
  expect(second?.shown).toBe("second")
  await api(`/api/sessions/${id}/queue/${first!.id}`, "PATCH", { text: "edited first", version: first!.version })
  await send(sender, [
    mcp("thread_queue", { action: "edit", session_id: id, entry_id: second!.id, text: "edited second" }),
    mcp("thread_queue", { action: "reorder", session_id: id, entry_id: second!.id, before_entry_id: first!.id }),
  ].join("\n"))
  const edited = await until(async () => {
    const entries = await queue(id)
    return entries[0]?.shown === "edited second" ? entries[0] : false
  })
  await api(`/api/sessions/${id}/queue/${edited.id}/reorder`, "POST", { version: edited.version })
  expect((await queue(id))[0]?.shown).toBe("edited first")
  const text = await until(async () => {
    const text = await transcript(id)
    return text.includes("echo(turn 3): edited second") ? text : false
  })
  expect(text).toContain("echo(turn 2): edited first")
}, 10_000)

test("restart interrupts before delivering fresh context without a handoff", async () => {
  const id = await session()
  const sender = await session()
  await send(id, `initial context ${"old history ".repeat(90)}`)
  await until(async () => (await transcript(id)).includes("echo(turn 1): initial context"))
  await send(id, "FAKE_DELAY_MS=900 should not finish")
  await send(sender, mcp("thread_send", { session_id: id, message: "fresh run", mode: "restart", fresh_context: true }))
  const text = await until(async () => {
    const text = await transcript(id)
    return text.includes("echo(turn 1):") && text.includes("sender_info") ? text : false
  })
  expect(text).not.toContain("echo(turn 2): FAKE_DELAY_MS=900")
  const { events } = await api(`/api/sessions/${id}/history`)
  const usage = events.map((row: any) => row.event).findLast((event: any) => event.type === "usage.update")
  expect(usage.usage.inputTokens).toBeLessThan(700)
}, 10_000)
