import { afterAll, beforeAll, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ScheduledTask, SessionSummary } from "@chunky/protocol"
import { reserveIntegrationServer } from "../test-server.ts"

const server = reserveIntegrationServer({
  prefix: "chunky-lifecycle-",
  port: 4633,
  env: { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1", CHUNKY_TEST_MIN_SCHEDULE_INTERVAL_MS: "50" },
})
const token = "lifecycle-test-token"
const base = server.baseUrl

beforeAll(async () => {
  writeFileSync(join(server.root, "settings.json"), JSON.stringify({ serverToken: token, provider: "fake-harness", onboardedAt: Date.now() }))
  await server.start()
})
afterAll(() => server.stop())

async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}

async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 4500
  do {
    const value = await read()
    if (predicate(value)) return value
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error("timed out waiting for lifecycle state")
}

const createSession = () => api<{ sessionId: string }>("/api/sessions", "POST", {})
const message = (id: string, text: string) => api(`/api/sessions/${id}/messages`, "POST", { text })
const readThread = async (id: string) => (await api<{ text: string }>(`/api/sessions/${id}/transcript?tools=1`)).text
const summary = async (id: string) => (await api<{ sessions: SessionSummary[] }>("/api/sessions/shell")).sessions.find((row) => row.sessionId === id)!
const organize = (id: string, action: string, snoozedUntil?: string) =>
  api(`/api/sessions/${id}/organize`, "POST", { action, snoozedUntil })

test("organization survives reads, resurfaces when snooze expires, and updates on work", async () => {
  const { sessionId: id } = await createSession()
  await organize(id, "pin")
  await organize(id, "archive")
  expect(await summary(id)).toMatchObject({ pinned: true, userArchived: true })
  await organize(id, "unarchive")
  await organize(id, "settle")
  expect((await summary(id)).settledAt).toBeNumber()

  await organize(id, "snooze", new Date(Date.now() + 800).toISOString())
  expect((await summary(id)).snoozedUntil).toBeNumber()
  const stream = await fetch(base + "/api/sessions/stream", {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3000),
  })
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) throw new Error("session stream ended before snooze expiration")
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split("\n\n")
      buffer = frames.pop() ?? ""
      const deltaPrefix = "event: delta\ndata: "
      const expired = frames.filter((frame) => frame.startsWith(deltaPrefix)).some((frame) => {
        const { upsert } = JSON.parse(frame.slice(deltaPrefix.length)) as { upsert: SessionSummary[] }
        return upsert.some((row) => row.sessionId === id && row.snoozedUntil === undefined)
      })
      if (expired) break
    }
  } finally {
    await reader.cancel()
  }
  expect((await summary(id)).snoozedUntil).toBeUndefined()

  await message(id, "FAKE_DELAY_MS=300 start work")
  expect(await until(() => summary(id), (row) => row.running === true)).not.toHaveProperty("settledAt")
  await until(() => summary(id), (row) => row.unread === true && !row.running)
  await organize(id, "mark_read")
  await organize(id, "unpin")
  expect(await summary(id)).toMatchObject({ pinned: false, unread: false, userArchived: false })
})

test("harness tools organize self and delegated children, with unrelated threads denied", async () => {
  const { sessionId: parent } = await createSession()
  const { sessionId: unrelated } = await createSession()
  await message(parent, 'MCP delegate_task {"task":"child work","title":"child work","provider":"fake-harness"}')
  const links = await until(
    () => api<{ tasks: Array<{ childSessionId: string; delivered: boolean }> }>(`/api/sessions/${parent}/tasks`),
    (result) => !!result.tasks[0]?.delivered,
  )
  const child = links.tasks[0]!.childSessionId
  await until(() => summary(parent), (row) => !row.running)
  await message(parent, [
    'MCP thread_organize {"action":"pin"}',
    `MCP thread_organize {"session_id":"${child}","action":"pin"}`,
    `MCP thread_organize {"session_id":"${unrelated}","action":"pin"}`,
  ].join("\n"))
  await until(() => readThread(parent), (value) => value.includes("own delegated children"))
  expect((await summary(parent)).pinned).toBe(true)
  expect((await summary(child)).pinned).toBe(true)
  expect((await summary(unrelated)).pinned).toBe(false)
})

test("a report-back reopens a settled parent before the queued turn starts", async () => {
  const { sessionId: parent } = await createSession()
  await message(parent, [
    'MCP delegate_task {"task":"FAKE_DELAY_MS=450 child work","provider":"fake-harness"}',
    'MCP thread_organize {"action":"settle"}',
    "FAKE_AFTER_MS=1000 parent still working",
  ].join("\n"))
  await until(() => summary(parent), (row) => row.running === true && !!row.settledAt)
  await until(() => summary(parent), (row) => row.running === true && row.settledAt === undefined)
  await until(() => readThread(parent), (value) => value.includes("chunky_task_result"))
})

test("a persona question reopens a thread settled during the same run", async () => {
  const { persona } = await api<{ persona: { id: string } }>("/api/personas", "POST", {
    name: "Lifecycle question", handle: "lifecycle-question", driver: { provider: "fake-harness" },
  })
  const { sessionId } = await createSession()
  await api(`/api/sessions/${sessionId}/persona`, "POST", { personaId: persona.id })
  await message(sessionId, [
    'MCP thread_organize {"action":"settle"}',
    'MCP persona_post_update {"kind":"question","text":"Which lifecycle date should we use?"}',
  ].join("\n"))
  await until(() => readThread(sessionId), (value) => value.includes("Posted."))
  expect((await summary(sessionId)).settledAt).toBeUndefined()
})

const schedulesPath = "/api/scheduled-tasks"
const createTask = (fields: Record<string, unknown>) =>
  api<{ task: ScheduledTask }>(schedulesPath, "POST", { title: "Lifecycle test", prompt: "scheduled hello", ...fields })
const task = async (id: string) => (await api<{ task: ScheduledTask }>(`${schedulesPath}/${id}`)).task
const success = (id: string) => until(() => task(id), (row) => row.lastStatus === "succeeded")

test("once, interval and manual runs track completion on both target modes", async () => {
  const { sessionId } = await createSession()
  const once = (await createTask({
    schedule: { type: "once", runAt: new Date(Date.now() + 180).toISOString() },
    target: { mode: "bound", sessionId },
  })).task
  expect((await success(once.id)).lastSessionId).toBe(sessionId)
  expect((await task(once.id)).nextRunAt).toBeNull()
  expect(await readThread(sessionId)).toContain("scheduled hello")

  const interval = (await createTask({
    prompt: "FAKE_DELAY_MS=250 slow interval",
    schedule: { type: "interval", everyMs: 100 },
    target: { mode: "new_thread", provider: "fake-harness" },
  })).task
  await until(() => task(interval.id), (row) => row.lastStatus === "running")
  const conflict = await fetch(`${base}${schedulesPath}/${interval.id}/run`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })
  expect(conflict.status).toBe(409)
  const first = await success(interval.id)
  await until(() => task(interval.id), (row) => row.lastStatus === "succeeded" && row.lastSessionId !== first.lastSessionId)
  await api(`${schedulesPath}/${interval.id}`, "PATCH", { enabled: false })
  expect((await task(interval.id)).nextRunAt).toBeNull()
  const manual = await api<{ runId: string }>(`${schedulesPath}/${interval.id}/run`, "POST")
  expect(manual.runId).toBeTruthy()
  await success(interval.id)
  await api(`${schedulesPath}/${interval.id}`, "DELETE")
})

test("the fake harness can create, update, run and delete its own schedule", async () => {
  const { sessionId } = await createSession()
  const input = {
    title: "Tool-created task", prompt: "run from an MCP-created schedule", enabled: false,
    schedule: { type: "interval", everyMs: 60_000 }, target: { mode: "bound", sessionId },
  }
  await message(sessionId, `MCP schedule_task ${JSON.stringify(input)}`)
  const tasks = await until(
    () => api<{ tasks: ScheduledTask[] }>(schedulesPath),
    (result) => result.tasks.some(({ createdBy }) => createdBy === sessionId),
  )
  const scheduled = tasks.tasks.find(({ createdBy }) => createdBy === sessionId)!
  await until(() => summary(sessionId), (row) => !row.running)
  await message(sessionId, [
    `MCP schedule_task {"id":"${scheduled.id}","title":"Updated by its creator"}`,
    "MCP list_scheduled_tasks {}",
    `MCP run_scheduled_task_now {"id":"${scheduled.id}"}`,
  ].join("\n"))
  expect(await success(scheduled.id)).toMatchObject({ title: "Updated by its creator", lastSessionId: sessionId })
  expect(await readThread(sessionId)).toContain(input.prompt)
  await message(sessionId, `MCP delete_scheduled_task {"id":"${scheduled.id}"}`)
  await until(
    () => api<{ tasks: ScheduledTask[] }>(schedulesPath),
    (result) => result.tasks.every(({ id }) => id !== scheduled.id),
  )
})

test("scheduled dispatch failures become visible as failed status", async () => {
  const { task: invalid } = await createTask({
    enabled: false,
    schedule: { type: "interval", everyMs: 60_000 },
    target: { mode: "new_thread", provider: "unregistered-provider" },
  })
  await api(`${schedulesPath}/${invalid.id}/run`, "POST")
  expect(await until(() => task(invalid.id), (row) => row.lastStatus === "failed")).toMatchObject({ lastSessionId: null })
})

test("webhook authentication, template rendering and deduplication", async () => {
  const schedule = { type: "webhook", secret: "signing-test-secret", dedupeSeconds: 30 }
  const signed = (await createTask({
    prompt: "Delivery {{body.issue.title}} via {{headers.x-provider}} for {{query.team}}; raw {{body}}",
    target: { mode: "new_thread", provider: "fake-harness" },
    schedule,
  })).task
  expect(signed.schedule).not.toHaveProperty("secret")
  const payload = '{"issue":{"title":"ready"},"number":7}'
  const signature = createHmac("sha256", schedule.secret).update(payload).digest("hex")
  const call = (headers: Record<string, string>, body = payload) => fetch(signed.webhookUrl! + "?team=infra", {
    method: "POST", body, headers: { "content-type": "application/json", "x-provider": "git", ...headers },
  })
  expect((await call({})).status).toBe(401)
  expect((await call({ "x-hub-signature-256": `sha256=${"0".repeat(64)}` })).status).toBe(401)
  const headers = { "x-hub-signature-256": `sha256=${signature}` }
  const accepted = await call(headers)
  expect(accepted.status).toBe(202)
  const { runId } = await accepted.json() as { runId: string }
  const repeated = await call(headers)
  expect(repeated.status).toBe(202)
  expect(await repeated.json()).toMatchObject({ runId, duplicate: true })
  const completed = await success(signed.id)
  const transcript = await readThread(completed.lastSessionId!)
  expect(transcript).toContain('Delivery "ready" via "git" for "infra"')
  expect(transcript).toContain('"number":7')
  expect(transcript).toContain("untrusted")

  const unsigned = (await createTask({ schedule: { type: "webhook" }, target: { mode: "new_thread" } })).task
  expect((await fetch(unsigned.webhookUrl!, { method: "POST", body: "x".repeat(256 * 1024 + 1) })).status).toBe(413)
  expect((await fetch(unsigned.webhookUrl!, { method: "POST", body: "text payload" })).status).toBe(202)
  await success(unsigned.id)
})
