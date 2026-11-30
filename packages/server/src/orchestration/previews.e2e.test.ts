import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ArtifactHtmlEvent, SessionHistoryResponse } from "@chunky/protocol"
import { reserveIntegrationServer } from "../test-server.ts"

const server = reserveIntegrationServer({
  prefix: "chunky-previews-",
  env: { ...process.env, CHUNKY_FAKE_HARNESS: "1", CHUNKY_DISABLE_PERSONA_HEARTBEAT: "1" },
})
const token = "previews-test-token"
const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }

beforeAll(async () => {
  writeFileSync(join(server.root, "settings.json"), JSON.stringify({ serverToken: token, provider: "fake-harness", onboardedAt: Date.now() }))
  await server.start()
})
afterAll(() => server.stop())

function request(path: string, init?: RequestInit) {
  return fetch(server.baseUrl + path, init)
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await request(path, body == null ? { headers: auth } : { headers: auth, method: "POST", body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return response.json() as Promise<T>
}

async function run(sessionId: string, name: string, args: unknown, version = 1): Promise<ArtifactHtmlEvent> {
  await api(`/api/sessions/${sessionId}/messages`, { text: `MCP ${name} ${JSON.stringify(args)}\nShow the preview.` })
  const deadline = Date.now() + 10_000
  do {
    const history = await api<SessionHistoryResponse>(`/api/sessions/${sessionId}/history`)
    const events = history.events.map(({ event }) => event)
    const result = events.find((event): event is ArtifactHtmlEvent => event.type === "artifact.html" && event.version === version)
    const last = events.findLast((event) => event.type === "session.status")
    if (result && last?.type === "session.status" && last.status === "idle") return result
    const failure = events.find((event) => event.type === "tool.end" && !event.ok)
    if (failure && failure.type === "tool.end") throw new Error(failure.output)
    await Bun.sleep(75)
  } while (Date.now() < deadline)
  throw new Error("No persisted artifact event for the requested version")
}

test("a fake harness renders and updates a persisted, authenticated HTML artifact", async () => {
  const { sessionId } = await api<{ sessionId: string }>("/api/sessions", {})
  const first = await run(sessionId, "html_render", { title: "Weekly sales", html: "<h1>Week one</h1>", height: 300, kind: "chart" })
  expect(first).toMatchObject({ sessionId, height: 300, version: 1, kind: "chart" })
  const url = `/api/artifacts/${first.artifactId}.html`
  expect((await request(url)).status).toBe(401)
  expect((await request(url + "?token=incorrect")).status).toBe(401)
  const res = await request(url + `?token=${token}`)
  expect(res.status).toBe(200)
  expect(res.url).not.toContain(token)
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8")
  expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts")
  expect(res.headers.get("content-security-policy")).toContain("connect-src 'none'")
  expect(res.headers.get("content-security-policy")).toContain("https://cdn.jsdelivr.net")
  expect(res.headers.get("referrer-policy")).toBe("no-referrer")
  expect(await res.text()).toContain("chunky.artifact.resize")

  const second = await run(sessionId, "html_render", { artifact_id: first.artifactId, html: "<h1>Week two</h1>" }, 2)
  expect(second).toEqual({ ...first, version: 2 })
  const latest = await request(url, { headers: auth })
  expect(await latest.text()).toContain("Week two")
  const source = await api<{ html: string }>(`/api/artifacts/${first.artifactId}/source?v=1`)
  expect(source.html).toBe("<h1>Week one</h1>")
}, 15_000)

test("file previews serve allowed relative assets inside their directory", async () => {
  const folder = join(server.root, "preview")
  mkdirSync(folder)
  writeFileSync(join(folder, "index.html"), '<link rel="stylesheet" href="style.css"><h1>Relative styles</h1>')
  writeFileSync(join(folder, "style.css"), "h1 { color: purple; }")
  writeFileSync(join(server.root, "outside.css"), "outside directory")
  symlinkSync(join(server.root, "outside.css"), join(folder, "escape.css"))
  const { sessionId } = await api<{ sessionId: string }>("/api/sessions", { cwd: server.root })
  const event = await run(sessionId, "html_preview", { path: "preview/index.html" })
  const { path } = await api<{ path: string }>(`/api/artifacts/${event.artifactId}/access`)
  const scope = path.slice(0, -"preview.html".length)
  const style = await request(scope + "style.css")
  expect(style.headers.get("content-type")).toContain("text/css")
  expect(await style.text()).toContain("purple")
  for (const asset of ["escape.css", "%2e%2e%2foutside.css", "%2e%2e%5coutside.css", "index.html"]) {
    expect((await request(scope + asset)).status).toBe(404)
  }
  const brokenGrant = scope.replace(/[a-f0-9]{64}\/$/, "0".repeat(64) + "/")
  expect((await request(brokenGrant + "style.css")).status).toBe(404)
  expect((await request(scope + "style.css", { method: "POST" })).status).toBe(405)
}, 15_000)

test("a harness drives the announced browser target, handles a dialog, and publishes a recording", async () => {
  const commands: { method: string; params?: unknown }[] = []
  let evaluateId: number | undefined
  let dialogOpen = false
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xn1QAAAAASUVORK5CYII="
  const cdp = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/json/list") {
        return Response.json(["mainview", "pane"].map((id) => ({
          id, type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/page/${id}`,
        })))
      }
      if (url.pathname === "/devtools/page/pane" && srv.upgrade(req)) return undefined
      return new Response(null, { status: 404 })
    },
    websocket: {
      message(ws, payload) {
        const { id, method, params } = JSON.parse(String(payload))
        commands.push({ method, params })
        if (method === "Runtime.evaluate" && params.expression === "prompt('Browser test')") {
          evaluateId = id
          dialogOpen = true
          ws.send(JSON.stringify({ method: "Page.javascriptDialogOpening", params: { type: "prompt", message: "Browser test" } }))
          return
        }
        if (method === "Page.handleJavaScriptDialog" && dialogOpen) {
          dialogOpen = false
          ws.send(JSON.stringify({ method: "Page.javascriptDialogClosed", params: {} }))
          ws.send(JSON.stringify({ id: evaluateId, result: { result: { value: "ok" } } }))
        }
        if (method === "Page.startScreencast") {
          ws.send(JSON.stringify({ method: "Page.screencastFrame", params: { data: png, sessionId: 12 } }))
        }
        const result = method === "Page.captureScreenshot" ? { data: png } : method === "Runtime.evaluate" ? { result: { value: true } } : {}
        ws.send(JSON.stringify({ id, result }))
      },
    },
  })
  try {
    const { sessionId } = await api<{ sessionId: string }>("/api/sessions", {})
    await api("/api/app/browser", { cdpPort: cdp.port, targetId: "pane", renderer: "cef", debuggable: true })
    await api(`/api/sessions/${sessionId}/messages`, {
      text: [
        'MCP browser_resize {"width":390,"height":844,"mobile":true}',
        'MCP browser_set_appearance {"color_scheme":"dark","reduced_motion":true}',
        'MCP browser_wait_for {"selector":"#ready","network_idle":true}',
        `MCP browser_evaluate ${JSON.stringify({ expression: "prompt('Browser test')" })}`,
        'MCP browser_dialog {"action":"accept","prompt_text":"ok"}',
        'MCP browser_recording_start {"title":"A pane recording"}',
        'MCP browser_recording_stop {}',
      ].join("\n"),
    })
    const deadline = Date.now() + 15_000
    do {
      const history = await api<SessionHistoryResponse>(`/api/sessions/${sessionId}/history`)
      const events = history.events.map(({ event }) => event)
      const error = events.find((event) => event.type === "tool.end" && !event.ok)
      if (error?.type === "tool.end") throw new Error(error.output)
      const event = events.find((event) => event.type === "artifact.video")
      if (event?.type === "artifact.video") {
        expect(event).toMatchObject({ sessionId, title: "A pane recording", frameCount: 1, version: 1 })
        const { path } = await api<{ path: string }>(`/api/artifacts/${event.artifactId}/access`)
        const media = await request(path + (event.format === "frames" ? "frame-0000.png" : ""))
        expect(media.ok).toBe(true)
        expect(media.headers.get("content-type")).toBe(event.format === "frames" ? "image/png" : "video/mp4")
        expect(commands).toContainEqual({ method: "Page.handleJavaScriptDialog", params: { accept: true, promptText: "ok" } })
        expect(commands).toContainEqual({ method: "Page.screencastFrameAck", params: { sessionId: 12 } })
        expect(commands.some(({ method }) => method === "Page.stopScreencast")).toBe(true)
        return
      }
      await Bun.sleep(100)
    } while (Date.now() < deadline)
    throw new Error("No persisted recording")
  } finally {
    cdp.stop(true)
  }
}, 20_000)
