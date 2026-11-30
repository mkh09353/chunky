// End-to-end orchestration over real HTTP + MCP, using the deterministic fake
// harness (CHUNKY_FAKE_HARNESS=1): a parent harness session calls delegate_task
// through Chunky's MCP endpoint, the child runs on another harness session, and
// its result is delivered back into the parent, which wakes and answers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { reserveIntegrationServer } from "../test-server.ts"

const root = mkdtempSync(join(tmpdir(), "chunky-orch-"))
const token = "orch-test-token"
const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() { return undefined } } })
const port = listener.port
listener.stop()
writeFileSync(join(root, "settings.json"), JSON.stringify({ serverToken: token, provider: "fake-harness", onboardedAt: Date.now() }))

const server = reserveIntegrationServer({
  prefix: "chunky-orch-", root, port,
  env: { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1", CHUNKY_RELAY: "0" },
})
const base = `http://127.0.0.1:${port}`
const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }

async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  let last: unknown
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(base + path, { ...init, headers: { ...auth, ...(init.headers ?? {}) } })
      const text = await res.text()
      if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status}: ${text}`)
      return (text ? JSON.parse(text) : null) as T
    } catch (err) {
      last = err
      if (!(err instanceof TypeError)) throw err // only retry connection errors while booting
      await Bun.sleep(50)
    }
  }
  throw last
}

async function until<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v) return v as T
    if (Date.now() > deadline) throw new Error("timed out waiting")
    await Bun.sleep(100)
  }
}

async function transcript(sessionId: string): Promise<string> {
  const r = await api<{ text: string }>(`/api/sessions/${sessionId}/transcript?tools=1`)
  return r.text
}

beforeAll(async () => { await server.start() })
afterAll(async () => { await server.stop() })

describe("multi-harness orchestration", () => {
  test("the fake harness is listed as a harness provider", async () => {
    await api("/api/info")
    const { harnesses } = await api<{ harnesses: Array<{ id: string; installed: boolean }> }>("/api/harnesses")
    const ids = harnesses.map((h) => h.id)
    for (const id of ["claude-code", "codex", "cursor", "antigravity", "pi"]) expect(ids).toContain(id)
    expect(harnesses.find((h) => (h.id as string) === "fake")?.installed).toBe(true)
    const { providers } = await api<{ providers: Array<{ id: string; harness?: { id: string } }> }>("/api/providers")
    expect(providers.find((p) => p.id === "codex-cli")?.harness?.id).toBe("codex")
    expect(providers.find((p) => p.id === "anthropic")?.harness).toBeUndefined()
  })

  test("MCP endpoint rejects the server token and browser origins", async () => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
    expect(res.status).toBe(401)
    const browser = await fetch(`${base}/mcp`, { method: "POST", headers: { ...auth, Origin: "https://evil.example" }, body: "{}" })
    expect(browser.status).toBe(403)
  })

  test("delegate_task: child runs on a harness and reports back to the parent", async () => {
    const { sessionId: parent } = await api<{ sessionId: string }>("/api/sessions", { method: "POST", body: JSON.stringify({}) })
    const delegate = JSON.stringify({ task: "investigate the zanzibar widget", title: "zanzibar probe", provider: "fake-harness" })
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP orchestrator_capabilities {}\nMCP delegate_task ${delegate}\nplease delegate` }) })

    const tasks = await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      return r.tasks.length && r.tasks[0].status === "completed" ? r.tasks : null
    })
    const task = tasks[0]
    expect(task.title).toBe("zanzibar probe")
    expect(task.provider).toBe("fake-harness")
    expect(task.result).toContain("echo(turn 1)")

    // The child's sidebar row carries its lineage.
    const { sessions } = await api<{ sessions: any[] }>("/api/sessions")
    const childRow = sessions.find((s) => s.sessionId === task.childSessionId)
    expect(childRow?.parentSessionId).toBe(parent)
    expect(childRow?.provider).toBe("fake-harness")

    // The parent was woken with the result and answered on a second turn.
    const text = await until(async () => {
      const t = await transcript(parent)
      return t.includes("echo(turn 2)") ? t : null
    })
    expect(text).toContain("chunky_task_result")
    expect(text).toContain("Started task")
  })

  test("thread_search finds the child by its content; thread_read reads it", async () => {
    const r = await api<{ hits: any[] }>(`/api/search?q=${encodeURIComponent("zanzibar")}`)
    expect(r.hits.length).toBeGreaterThan(0)
    expect(r.hits.some((h) => String(h.snippet).toLowerCase().includes("zanzibar"))).toBe(true)
  })

  test("personas: create, message the home thread, persona block is applied, updates feed works", async () => {
    const { persona } = await api<{ persona: any }>("/api/personas", {
      method: "POST",
      body: JSON.stringify({ name: "Neon", handle: "neon", emoji: "🟣", driver: { provider: "fake-harness" }, instructions: "Own the Neon project.", owns: [{ kind: "project", ref: "neon" }] }),
    })
    expect(persona.handle).toBe("neon")
    const sent = await api<{ sessionId: string }>(`/api/personas/neon/message`, {
      method: "POST",
      body: JSON.stringify({ text: `MCP persona_post_update {"kind":"update","text":"neon is green"}\nstatus please` }),
    })
    const text = await until(async () => {
      const t = await transcript(sent.sessionId)
      return t.includes("[persona active]") ? t : null
    })
    expect(text).toContain("Posted.")
    const { updates } = await api<{ updates: any[] }>(`/api/personas/neon/updates`)
    expect(updates[0]?.text).toBe("neon is green")
    const again = await api<{ persona: any }>(`/api/personas/neon`)
    expect(again.persona.homeSessionId).toBe(sent.sessionId)
  })

  test("results from several children are coalesced into one report-back turn", async () => {
    const { sessionId: parent } = await api<{ sessionId: string }>("/api/sessions", { method: "POST", body: JSON.stringify({}) })
    const t = (n: number) => `MCP delegate_task {"task":"FAKE_DELAY_MS=${300 + n * 50} part ${n}","title":"part ${n}","provider":"fake-harness"}`
    // FAKE_AFTER_MS keeps the PARENT busy (after delegating) while the children finish.
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `${t(1)}\n${t(2)}\n${t(3)}\nFAKE_AFTER_MS=1500 fan out` }) })
    const text = await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      if (r.tasks.length !== 3 || r.tasks.some((x) => x.status !== "completed" || !x.delivered)) return null
      const tx = await transcript(parent)
      return tx.includes("echo(turn 2)") ? tx : null
    })
    expect(text).toContain("3 tasks finished")
    expect(text).not.toContain("echo(turn 3)")
  })

  test("thread_send to a finished child re-opens its task and reports back again", async () => {
    const { sessionId: parent } = await api<{ sessionId: string }>("/api/sessions", { method: "POST", body: JSON.stringify({}) })
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP delegate_task {"task":"first pass","provider":"fake-harness"}\ngo` }) })
    const first = await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      return r.tasks[0]?.status === "completed" ? r.tasks[0] : null
    })
    // Let the parent's wake turn settle before sending from it again.
    await until(async () => (await transcript(parent)).includes("echo(turn 2)"))
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP thread_send {"session_id":"${first.childSessionId}","message":"second pass"}\nfollow up` }) })
    await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      return r.tasks[0]?.status === "completed" && String(r.tasks[0].result).includes("turn 2") ? r.tasks[0] : null
    })
  })

  test("thread_send with wait returns the reply inline and does not report back twice", async () => {
    const { sessionId: parent } = await api<{ sessionId: string }>("/api/sessions", { method: "POST", body: JSON.stringify({}) })
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP delegate_task {"task":"draft","provider":"fake-harness"}\ngo` }) })
    const first = await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      return r.tasks[0]?.status === "completed" ? r.tasks[0] : null
    })
    await until(async () => (await transcript(parent)).includes("echo(turn 2)"))
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP thread_send {"session_id":"${first.childSessionId}","message":"tighten it","wait":true}\nfollow up inline` }) })
    const text = await until(async () => {
      const t = await transcript(parent)
      return t.includes("echo(turn 3)") && t.includes("Reply from") ? t : null
    })
    await Bun.sleep(600)
    const after = await transcript(parent)
    expect(after).not.toContain("echo(turn 4)")
    expect(text.match(/user \(from task/g)?.length).toBe(1)
  })
  test("delegate_task mode:wait returns inline and does not also report back", async () => {
    const { sessionId: parent } = await api<{ sessionId: string }>("/api/sessions", { method: "POST", body: JSON.stringify({}) })
    await api(`/api/sessions/${parent}/messages`, { method: "POST", body: JSON.stringify({ text: `MCP delegate_task {"task":"quick sum","provider":"fake-harness","mode":"wait"}\nwait for it` }) })
    await until(async () => {
      const r = await api<{ tasks: any[] }>(`/api/sessions/${parent}/tasks`)
      return r.tasks[0]?.status === "completed" && r.tasks[0].delivered ? r.tasks[0] : null
    })
    await until(async () => (await transcript(parent)).includes("echo(turn 1)"))
    await Bun.sleep(800)
    const text = await transcript(parent)
    expect(text).toContain("Status: completed")
    expect(text).not.toContain("user (from task")
    expect(text).not.toContain("echo(turn 2)")
  })
})
