// Run with bun src/harness/drivers/pi.manual.ts [provider/model | --mock-model].
// Uses a disposable Pi home so OAuth refresh and RPC model changes stay isolated.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { HarnessTurnRequest } from "../types.ts"
import { piDriver } from "./pi.ts"

const root = mkdtempSync(join(tmpdir(), "chunky-pi-manual-"))
const home = join(root, "home")
const agentDir = join(home, ".pi", "agent")
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")
const workspace = join(root, "workspace")
const token = "local-pi-test"
const mockModel = process.argv[2] === "--mock-model"
const methods: string[] = []
const echoes: string[] = []

// Exercise the real CLI and its tool loop when configured providers are unavailable.
async function chatCompletion(req: Request): Promise<Response> {
  const { messages, tools } = await req.json()
  const last = messages.at(-1)
  const remembersPong = messages.some((message: { role: string; content: unknown }) =>
    message.role === "assistant" && message.content === "PONG")
  const firstPrompt = JSON.stringify(last.content).includes("Reply with the word PONG")
  let delta: object = { content: firstPrompt || remembersPong ? "PONG" : "MISSING CONTEXT" }
  let finishReason = "stop"
  if (last.role === "user" && JSON.stringify(last.content).includes("Call chunky_echo")) {
    const advertised = tools.some((tool: { function: { name: string } }) => tool.function.name === "chunky_echo")
    const instructions = JSON.stringify(messages.find((message: { role: string }) => message.role === "system")?.content)
    const echoText = instructions?.match(/The bridge verification string is ([-\w]+)/)?.[1]
    if (advertised && echoText) {
      delta = { tool_calls: [{ index: 0, id: "call_echo", type: "function", function: {
        name: "chunky_echo", arguments: JSON.stringify({ text: echoText }),
      } }] }
      finishReason = "tool_calls"
    }
  }
  const chunks = [{ delta: { role: "assistant", ...delta }, finish_reason: null }, { delta: {}, finish_reason: finishReason }]
  const serialize = (choice: { delta: object; finish_reason: string | null }) => "data: " + JSON.stringify({
    id: "chatcmpl-local", object: "chat.completion.chunk", model: "pi-smoke",
    choices: [{ index: 0, ...choice }],
  }) + "\n\n"
  const headers = { "Content-Type": "text/event-stream" }
  if (JSON.stringify(last.content).includes("Start a reply so I can interrupt")) {
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(serialize({ delta: { content: "P" }, finish_reason: null })))
      },
    }), { headers })
  }
  return new Response(chunks.map(serialize).join("") + "data: [DONE]\n\n", { headers })
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (mockModel && new URL(req.url).pathname === "/v1/chat/completions") return chatCompletion(req)
    if (req.headers.get("authorization") !== `Bearer ${token}`
      || req.headers.get("x-chunky-test") !== "pi") return new Response(null, { status: 401 })
    const request = await req.json()
    methods.push(request.method)
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: request.id, result })
    switch (request.method) {
      case "initialize":
        if (request.params.protocolVersion !== "2025-06-18") return new Response(null, { status: 400 })
        return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pi-test", version: "1" } })
      case "notifications/initialized":
        return new Response(null, { status: 202 })
      case "tools/list":
        return reply({ tools: [{
          name: "echo",
          description: "Returns the provided text",
          inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        }] })
      case "tools/call": {
        if (request.params.name !== "echo") return new Response(null, { status: 400 })
        const { text } = request.params.arguments
        echoes.push(text)
        return reply({ content: [{ type: "text", text }] })
      }
      default:
        return new Response(null, { status: 400 })
    }
  },
})

try {
  mkdirSync(workspace)
  mkdirSync(join(home, ".pi"), { recursive: true })
  const copiedFiles = ["auth.json", "settings.json", "models.json"]
  const skippedPaths = new Set(["sessions", ...copiedFiles].map((name) => join(sourceAgentDir, name)))
  cpSync(sourceAgentDir, agentDir, {
    recursive: true,
    filter: (path) => !skippedPaths.has(path),
  })
  for (const name of copiedFiles) {
    const file = Bun.file(join(sourceAgentDir, name))
    if (await file.exists()) writeFileSync(join(agentDir, name), await file.bytes(), { mode: 0o600 })
  }
  process.env.HOME = home
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.CHUNKY_HOME = join(root, "chunky")
  if (mockModel) {
    const modelsPath = join(agentDir, "models.json")
    const config = await Bun.file(modelsPath).exists() ? JSON.parse(readFileSync(modelsPath, "utf8")) : {}
    config.providers ??= {}
    config.providers["chunky-manual"] = {
      baseUrl: new URL("/v1", server.url).href,
      api: "openai-completions",
      apiKey: "local-test-key",
      models: [{ id: "pi-smoke", name: "Local Pi smoke test" }],
    }
    writeFileSync(modelsPath, JSON.stringify(config))
    process.env.PI_OFFLINE = "1"
  }

  console.log("Detected Pi", await piDriver.detect())
  const models = await piDriver.listModels()
  console.log("Available model slugs", models.map((model) => model.id).join(", "))
  const model = mockModel ? "chunky-manual/pi-smoke" : process.argv[2]
  if (model && !models.some((candidate) => candidate.id === model)) throw new Error(`Model unavailable: ${model}`)
  let resumeId: string | null = null
  let endReason: string | undefined
  async function turn(prompt: string, systemAppend = "", interrupt?: AbortController) {
    const timeout = AbortSignal.timeout(120_000)
    endReason = undefined
    const req: HarnessTurnRequest = {
      sessionId: "pi-manual",
      resumeId,
      workspace,
      selection: { provider: "pi", ...(model ? { model, effort: "low" } : {}) },
      systemAppend,
      mcp: { url: server.url.href, token, headers: { "X-Chunky-Test": "pi" } },
      prompt,
      signal: interrupt ? AbortSignal.any([timeout, interrupt.signal]) : timeout,
      emit(event) {
        console.log(JSON.stringify(event))
        if (event.type === "message.delta") interrupt?.abort()
        if (event.type === "message.end") endReason = event.reason
      },
    }
    const result = await piDriver.runTurn(req)
    if (!result.nativeSessionId) throw new Error("Missing persisted Pi session path")
    if (resumeId && result.nativeSessionId !== resumeId) throw new Error("Pi changed native sessions")
    resumeId = result.nativeSessionId
    console.log("Turn finished", { session: basename(resumeId), finalText: result.finalText })
    return result.finalText
  }

  if ((await turn("Reply with the word PONG")).trim() !== "PONG") throw new Error("Unexpected first reply")
  if ((await turn("What was the word you just replied with? Reply with only that word.")).trim() !== "PONG") {
    throw new Error("The running Pi session lost the prior turn")
  }
  if (methods.filter((method) => method === "initialize").length !== 1) throw new Error("Pi process was not reused")

  piDriver.dispose?.("pi-manual")
  const resumed = await turn(
    "Call chunky_echo with the argument text set to the bridge verification string from your system instructions, then reply with only the word from our first turn.",
    "The bridge verification string is MCP-PONG-314.",
  )
  if (resumed.trim() !== "PONG") throw new Error("The resumed Pi session lost the prior turn")
  if (!echoes.includes("MCP-PONG-314")) throw new Error("Pi did not call the echo tool with the system instructions")
  console.log("MCP exchange", methods.join(" -> "))
  if (mockModel) {
    const interrupted = await turn("Start a reply so I can interrupt", "", new AbortController())
    if (interrupted !== "P" || endReason !== "interrupted") throw new Error("Pi did not retain the interrupted reply")
  }
} finally {
  piDriver.shutdown?.()
  server.stop(true)
  rmSync(root, { recursive: true, force: true })
}
