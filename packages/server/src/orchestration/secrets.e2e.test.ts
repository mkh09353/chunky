import { afterAll, beforeAll, expect, test } from "bun:test"
import { readSessionEventStream, type AgentEvent, type OrchestrationTask, type SecretMetadata, type SessionHistoryResponse, type UsageHold } from "@chunky/protocol"
import { Database } from "bun:sqlite"
import { existsSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { reserveIntegrationServer } from "../test-server.ts"

const token = "secrets-test-token"
const env = { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1" }
const server = reserveIntegrationServer({ prefix: "chunky-secrets-", port: 4634, env })
writeFileSync(join(server.root, "settings.json"), JSON.stringify({ serverToken: token, provider: "fake-harness", onboardedAt: Date.now() }))

const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
const request = (path: string, init?: RequestInit) => fetch(server.baseUrl + path, { ...init, headers })
beforeAll(() => server.start())
afterAll(() => server.stop())

function post(path: string, body?: unknown): Promise<Response> {
  return request(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) })
}

async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return res.json() as Promise<T>
}

async function session(): Promise<string> {
  return (await json<{ sessionId: string }>(post("/api/sessions", { repositoryScope: "none" }))).sessionId
}

async function send(id: string, text: string): Promise<void> {
  expect((await post(`/api/sessions/${id}/messages`, { text })).status).toBe(202)
}

async function history(id: string): Promise<AgentEvent[]> {
  const page = await json<SessionHistoryResponse>(request(`/api/sessions/${id}/history`))
  return page.events.map(({ event }) => event)
}

async function until<T>(read: () => Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 4000
  for (;;) {
    const result = await read()
    if (result !== undefined && result !== false) return result
    if (Date.now() >= deadline) throw new Error("Condition did not settle")
    await Bun.sleep(25)
  }
}

async function watchSession(id: string) {
  const abort = new AbortController()
  const stream = await request(`/api/sessions/${id}/events?stream=v2`, { signal: abort.signal })
  expect(stream.status).toBe(200)
  const frames: Array<{ kind: string; event?: AgentEvent }> = []
  const done = (async () => {
    try {
      for await (const frame of readSessionEventStream(stream)) {
        if ("event" in frame) frames.push(frame)
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error
    }
  })()
  return {
    frames,
    next: <T extends AgentEvent["type"]>(type: T) => until(async () =>
      frames.find(({ event }) => event?.type === type) as { kind: string; event: Extract<AgentEvent, { type: T }> } | undefined),
    async close() { abort.abort(); await done },
  }
}

test("secret and hold metadata routes are available", async () => {
  expect(await json(request("/api/secrets"))).toEqual({ secrets: [] })
  expect(await json(request("/api/holds"))).toEqual({ holds: [] })
})

test("private submit returns opaque references and keeps values out of events and history", async () => {
  const id = await session()
  const stream = await watchSession(id)
  const secret = "fixture-secret-0318-private"
  try {
    await send(id, 'MCP request_secret {"label":"Example","reason":"Connect the example server","url":"https://example.com/sign-in","fields":[{"name":"token","label":"Token"},{"name":"user","label":"User","secret":false}]}')
    const { kind, event } = await stream.next("app.request_secret")
    expect(kind).toBe("live")
    expect(event.fields).toHaveLength(2)
    expect(event.url).toBe("https://example.com/sign-in")
    const path = `/api/secrets/requests/${event.requestId}`
    expect((await post(path, { values: { token: secret, user: "bad\ninput" } })).status).toBe(400)
    expect(await json(post(path, { values: { token: secret, user: "fixture-user" } }))).toEqual({ ok: true })
    expect((await stream.next("app.secret_request_closed")).kind).toBe("live")
    await stream.next("tool.end")
    const { secrets } = await json<{ secrets: SecretMetadata[] }>(request("/api/secrets"))
    expect(secrets.map(({ name }) => name).sort()).toEqual(["token", "user"])
    const key = secrets.find(({ name }) => name === "token")!
    expect(statSync(join(server.root, "secrets", key.id)).mode & 0o777).toBe(0o600)
    const events = JSON.stringify(await history(id))
    expect(events).toContain(`secret://${key.id}`)
    for (const payload of [events, JSON.stringify(stream.frames), JSON.stringify(secrets)]) expect(payload).not.toContain(secret)
    expect(events).not.toContain("app.request_secret")
    expect(events).not.toContain("app.secret_request_closed")

    const db = new Database(join(server.root, "chunky.db"), { readonly: true })
    try {
      const rows = JSON.stringify(db.query("SELECT json FROM events WHERE session_id=?").all(id))
      expect(rows).not.toContain(secret)
      expect(rows).not.toContain("app.request_secret")
    } finally { db.close() }

    const configPath = join(server.root, "mcp-fixture-settings.json")
    writeFileSync(configPath, JSON.stringify({ mcpServers: {
      remote: { url: "https://example.com/mcp", headers: { Authorization: `Bearer secret://${key.id}` } },
      local: { type: "stdio", command: "example", env: { TOKEN: `secret://${key.id}` } },
    } }))
    const builder = resolve(import.meta.dir, "../anthropic-runner.ts")
    const checkMcp = Bun.spawnSync([process.execPath, "-e", `
      import { externalMcpConfig } from ${JSON.stringify(builder)}
      const { servers } = await externalMcpConfig()
      const expected = "fixture-secret-0318-private"
      if (servers.remote?.headers.Authorization !== "Bearer " + expected || servers.local?.env.TOKEN !== expected) process.exit(1)
    `], { cwd: server.root, env: { ...env, CHUNKY_SETTINGS: configPath, CHUNKY_AUTH: join(server.root, "auth.json"), CHUNKY_DB: join(server.root, "chunky.db"), CHUNKY_GRAPH_DB: join(server.root, "mcp-fixture-graph.db") } })
    expect(checkMcp.exitCode).toBe(0)
    expect(checkMcp.stdout.length).toBe(0)

    expect(await json(request("/api/secrets", { method: "DELETE", body: JSON.stringify({ id: key.id }) }))).toEqual({ ok: true })
    expect((await json<{ secrets: SecretMetadata[] }>(request("/api/secrets"))).secrets.some((row) => row.id === key.id)).toBe(false)
    expect((await post(path, { values: { token: secret, user: "fixture-user" } })).status).toBe(404)
  } finally { await stream.close() }
})

test("file delivery creates an owner-only file that a shell can read and remove", async () => {
  const id = await session()
  const stream = await watchSession(id)
  const secret = "fixture-file-private"
  let path: string | undefined
  try {
    await send(id, 'MCP request_secret {"label":"Temporary credential","reason":"Run a command","delivery":"file"}')
    const { event } = await stream.next("app.request_secret")
    await json(post(`/api/secrets/requests/${event.requestId}`, { values: { value: secret } }))
    const { event: result } = await stream.next("tool.end")
    path = (JSON.parse(result.output) as { files: { value: string } }).files.value
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
    const command = Bun.spawnSync(["sh", "-c", 'test "$(exec 3< "$1" && rm -- "$1" && cat <&3)" = "fixture-file-private"', "sh", path])
    expect(command.exitCode).toBe(0)
    expect(command.stdout.length).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(JSON.stringify(await history(id))).not.toContain(secret)
  } finally {
    if (path) rmSync(path, { force: true })
    await stream.close()
  }
})

test("secret cancel and timeout close the private card and settle MCP", async () => {
  for (const action of ["cancel", "timeout"] as const) {
    const id = await session()
    const stream = await watchSession(id)
    try {
      await send(id, `MCP request_secret {"label":"Temporary","reason":"Test waiting","timeout_ms":${action === "timeout" ? 200 : 5000}}`)
      const { event } = await stream.next("app.request_secret")
      if (action === "cancel") await json(post(`/api/secrets/requests/${event.requestId}`, { cancel: true }))
      expect((await stream.next("app.secret_request_closed")).kind).toBe("live")
      expect((await stream.next("tool.end")).event.output).toContain(action === "cancel" ? "cancelled" : "timed out")
    } finally { await stream.close() }
  }
})

async function holdFor(id: string): Promise<UsageHold | undefined> {
  return (await json<{ holds: UsageHold[] }>(request("/api/holds"))).holds.find((hold) => hold.sessionId === id)
}

test("harness quota failure persists a hold and automatically continues the same thread", async () => {
  const id = await session()
  const stream = await watchSession(id)
  try {
    await send(id, "FAKE_USAGE_LIMIT resets_in_ms=550")
    const { kind, event: hold } = await stream.next("usage.hold")
    expect(kind).toBe("event")
    expect(hold).toMatchObject({ sessionId: id, provider: "fake-harness", attempts: 1 })
    expect(hold.resumeAt - Date.now()).toBeLessThan(600)
    expect(await holdFor(id)).toMatchObject({ resumeAt: hold.resumeAt })
    const { sessions } = await json<{ sessions: Array<{ sessionId: string; usageHold?: UsageHold }> }>(request("/api/sessions?scope=none"))
    expect(sessions.find((row) => row.sessionId === id)?.usageHold?.resumeAt).toBe(hold.resumeAt)
    expect((await stream.next("usage.resumed")).kind).toBe("event")
    await until(async () => (await history(id)).some((ev) => ev.type === "message.delta" && ev.text.includes("echo(turn 2): You were paused")))
    expect(await holdFor(id)).toBeUndefined()
  } finally { await stream.close() }
})

test("cancel stops scheduled recovery and resume-now advances a hold", async () => {
  const cancelled = await session()
  await send(cancelled, "FAKE_USAGE_LIMIT resets_in_ms=900")
  await until(() => holdFor(cancelled))
  expect(await json(post(`/api/holds/${cancelled}/cancel`))).toEqual({ ok: true })
  await Bun.sleep(950)
  const events = await history(cancelled)
  expect(events.some((ev) => ev.type === "usage.hold_cancelled")).toBe(true)
  expect(events.some((ev) => ev.type === "usage.resumed")).toBe(false)
  expect(await holdFor(cancelled)).toBeUndefined()

  const manual = await session()
  await send(manual, "FAKE_USAGE_LIMIT resets_in_ms=60000")
  await until(() => holdFor(manual))
  expect(await json(post(`/api/holds/${manual}/resume-now`))).toEqual({ ok: true })
  await until(async () => (await history(manual)).some((ev) => ev.type === "usage.resumed"))
})

test("goal stays active during a hold and pauses on explicit cancellation", async () => {
  const id = await session()
  const path = `/api/sessions/${id}/goal`
  await json(post(path, { objective: "FAKE_USAGE_LIMIT resets_in_ms=60000\nFinish this goal" }))
  await until(() => holdFor(id))
  expect(await json(request(path))).toMatchObject({ goal: { status: "active" } })
  await json(post(`/api/holds/${id}/cancel`))
  expect(await json(request(path))).toMatchObject({ goal: { status: "paused" } })
})

test("a held delegated child stays running and reports back after a server restart", async () => {
  const parent = await session()
  const delegate = JSON.stringify({ task: "FAKE_USAGE_LIMIT resets_in_ms=2400\nContinue after recovery", provider: "fake-harness", title: "Held child" })
  await send(parent, `MCP delegate_task ${delegate}`)
  const task = await until(async () => {
    const out = await json<{ tasks: OrchestrationTask[] }>(request(`/api/sessions/${parent}/tasks`))
    return out.tasks[0]
  })
  const hold = await until(() => holdFor(task.childSessionId))
  const taskPath = `/api/tasks/${task.taskId}`
  const snapshot = await json<{ task: OrchestrationTask & { heldUntil?: number } }>(request(taskPath))
  expect(snapshot.task).toMatchObject({ status: "running", heldUntil: hold.resumeAt })
  const gotReport = async () => (await history(parent)).some((event) =>
    event.type === "message.user" && event.from === `task ${task.taskId.slice(0, 8)}` && event.text.includes('Task "Held child" completed'))
  expect(await gotReport()).toBe(false)

  server.proc!.kill("SIGTERM")
  await server.proc!.exited
  const restarted = reserveIntegrationServer({ prefix: "chunky-secrets-", root: server.root, port: server.port, env })
  try {
    await restarted.start()
    expect((await json<{ task: OrchestrationTask }>(request(taskPath))).task.status).toBe("running")
    await until(async () => {
      const { task: latest } = await json<{ task: OrchestrationTask }>(request(taskPath))
      return latest.status === "completed" && latest.delivered
    })
    expect(await gotReport()).toBe(true)
  } finally { await restarted.stop() }
}, 8000)
