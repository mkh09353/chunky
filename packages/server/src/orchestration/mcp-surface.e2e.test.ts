import { afterAll, beforeAll, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { OrchestrationTask } from "@chunky/protocol"
import { reserveIntegrationServer } from "../test-server.ts"

const token = "mcp-surface-test-token"
const server = reserveIntegrationServer({
  prefix: "chunky-mcp-surface-",
  env: { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1" },
})
writeFileSync(join(server.root, "settings.json"), JSON.stringify({
  serverToken: token, provider: "fake-harness", onboardedAt: Date.now(),
}))

beforeAll(() => server.start())
afterAll(() => server.stop())

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(server.baseUrl + path, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return (await response.text().then((text) => text && JSON.parse(text))) as T
}

async function session() {
  return (await api<{ sessionId: string }>("/api/sessions", {})).sessionId
}

function turn(sessionId: string, ...lines: string[]) {
  return api(`/api/sessions/${sessionId}/messages`, { text: lines.join("\n") })
}

function mcp(name: string, args: Record<string, unknown>) {
  return `MCP ${name} ${JSON.stringify(args)}`
}

async function until<T>(check: () => Promise<T | false | undefined>): Promise<T> {
  const deadline = Date.now() + 5000
  while (true) {
    const result = await check()
    if (result) return result
    if (Date.now() >= deadline) throw new Error("Timed out waiting for MCP result")
    await Bun.sleep(25)
  }
}

async function transcript(sessionId: string) {
  return (await api<{ text: string }>(`/api/sessions/${sessionId}/transcript?tools=1&maxChars=40000`)).text
}

async function completedTask(parent: string) {
  return until(async () => {
    const { tasks } = await api<{ tasks: OrchestrationTask[] }>(`/api/sessions/${parent}/tasks`)
    return tasks[0] && tasks[0].status !== "running" ? tasks[0] : undefined
  })
}

const schema = {
  type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false,
}

test("deferred harness tools discover and call hidden tools and update session state", async () => {
  const id = await session()
  await turn(id, "MCP_LIST", mcp("update_todos", {
    todos: [{ id: "first", content: "Verify bridge", status: "pending" }],
  }), mcp("create_goal", { objective: "Verify a harness goal" }), mcp("goal_complete", { summary: "Verified through MCP." }),
  mcp("notes", { action: "list" }), mcp("chunky_tool_search", { query: "notes" }), mcp("chunky_tool_call", {
    name: "notes", arguments: { action: "write", text: "Harness note" },
  }), mcp("chunky_tool_call", { name: "notes", arguments: { action: "read" } }))
  const text = await until(async () => {
    const t = await transcript(id)
    return t.includes("Harness note") && t.includes("echo(turn 1)") && t.includes('"inputSchema"') ? t : false
  })
  expect(text).toContain('"chunky_tool_search","chunky_tool_call"')
  // Unlisted tools stay callable by name (a harness may call one it found via search).
  expect(text).toContain("No session notes.")
  expect(text).toContain("Todos updated (replace)")
  expect(text).toContain("Goal created")
  const { goal } = await api<{ goal: { status: string; objective: string } }>(`/api/sessions/${id}/goal`)
  expect(goal).toMatchObject({ status: "complete", objective: "Verify a harness goal" })
  const todos = await api<{ content: string }[]>(`/api/sessions/${id}/todos`)
  expect(todos[0]?.content).toBe("Verify bridge")
})

test("delegate_task rejects invalid submissions, persists a valid value and reports it back", async () => {
  const parent = await session()
  const task = [mcp("submit_output", { json: '{"count":"wrong"}' }), mcp("submit_output", { json: '{"count":2}' }),
    mcp("submit_output", { json: '{"count":999}' })].join("\n")
  await turn(parent, mcp("delegate_task", { task, output_schema: schema, mode: "wait" }))
  const row = await completedTask(parent)
  expect(row.outputSchema).toEqual(schema)
  expect(row.output).toEqual({ count: 2 })
  expect(row.outputMissing).toBeUndefined()
  expect(row.result).toContain("/count must be integer")
  expect(row.result).toContain("already submitted")
  const text = await until(async () => {
    const t = await transcript(parent)
    return (t.match(/<output>\{"count":2\}<\/output>/g)?.length ?? 0) >= 2 ? t : false
  })
  expect(text.match(/<output>\{"count":2\}<\/output>/g)?.length).toBeGreaterThanOrEqual(2)
  await turn(parent, mcp("task_status", { task_id: row.taskId }))
  expect(await until(async () => {
    const t = await transcript(parent)
    return t.includes("echo(turn 3)") && (t.match(/<output>\{"count":2\}<\/output>/g)?.length ?? 0) >= 3 ? t : false
  })).toContain('<output>{"count":2}</output>')
})

test("missing output triggers one nudge and is reported as missing", async () => {
  const parent = await session()
  await turn(parent, mcp("delegate_task", { task: "Finish without using a tool", output_schema: schema }))
  const task = await completedTask(parent)
  expect(task.output).toBeUndefined()
  expect(task.outputMissing).toBe(true)
  const child = await transcript(task.childSessionId)
  expect(child.match(/You must call submit_output before finishing\./g)).toHaveLength(1)
  expect(child).toContain("echo(turn 2)")
  expect(child).not.toContain("echo(turn 3)")
  expect(await until(async () => {
    const t = await transcript(parent)
    return t.includes("<output_missing />") ? t : false
  })).toContain("chunky_task_result")
})

test("thread_launch and queued thread_send keep separate schemas and thread_wait can return early", async () => {
  const parent = await session()
  await turn(parent, mcp("thread_launch", {
    prompt: [mcp("submit_output", { json: '{"count":1}' }), "FAKE_AFTER_MS=2200"].join("\n"), output_schema: schema,
  }))
  const child = await until(async () => (await transcript(parent)).match(/Launched thread ([\w-]+)/)?.[1])
  await turn(parent, mcp("thread_wait", { session_ids: [child], until_output: true, timeout_ms: 1500 }))
  const first = await until(async () => {
    const t = await transcript(parent)
    return t.includes("echo(turn 2)") && t.includes('<output>{"count":1}</output>') ? t : false
  })
  expect(first).toContain(`${child} · still running\n<output>{"count":1}</output>`)
  const nextSchema = { type: "null" }
  await turn(parent, mcp("thread_send", {
    session_id: child, message: mcp("submit_output", { json: "null" }), output_schema: nextSchema, wait: true, timeout_ms: 5000,
  }))
  const second = await until(async () => {
    const t = await transcript(parent)
    return t.includes("echo(turn 3)") && t.includes("<output>null</output>") ? t : false
  })
  expect(second).toContain("<output>null</output>")
})
