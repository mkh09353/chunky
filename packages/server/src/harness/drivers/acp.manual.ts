// Run from the repo with bun packages/server/src/harness/drivers/acp.manual.ts.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HarnessTurnRequest } from "../types.ts"
import { antigravityDriver } from "./antigravity.ts"
import { cursorDriver } from "./cursor.ts"

const workspace = await mkdtemp(join(tmpdir(), "chunky-acp-"))
const token = crypto.randomUUID()
let echoCalls = 0
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 })
    if (req.method === "GET") return new Response(null, { status: 405 })
    const message = await req.json() as { id?: number | string; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { text?: string } } }
    console.log("MCP", message.method)
    if (message.id == null) return new Response(null, { status: 202 })
    let result: unknown
    switch (message.method) {
      case "initialize":
        result = { protocolVersion: message.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "chunky-acp-smoke", version: "1" } }
        break
      case "tools/list":
        result = { tools: [{ name: "echo", description: "Return the supplied text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] }
        break
      case "tools/call": {
        const text = message.params?.arguments?.text ?? ""
        if (message.params?.name !== "echo") {
          return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } })
        }
        if (text === "PONG") echoCalls++
        result = { content: [{ type: "text", text }] }
        break
      }
      default:
        return Response.json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unknown method" } })
    }
    return Response.json({ jsonrpc: "2.0", id: message.id, result })
  },
})

try {
  console.log("Cursor", await cursorDriver.detect(), { models: (await cursorDriver.listModels()).length })
  console.log("Antigravity", await antigravityDriver.detect())
  const model = process.env.CHUNKY_ACP_SMOKE_MODEL ?? "auto"
  const request: HarnessTurnRequest = {
    sessionId: "acp-smoke",
    resumeId: null,
    workspace,
    selection: { provider: "cursor", model },
    prompt: "Reply with the word PONG",
    systemAppend: "Keep answers concise.",
    mcp: null,
    emit: (event) => console.log("event", event),
    signal: AbortSignal.timeout(90_000),
  }
  const first = await cursorDriver.runTurn(request)
  console.log("first", first)
  if (!first.nativeSessionId) throw new Error("Cursor did not return a native session ID")

  const second = await cursorDriver.runTurn({ ...request, resumeId: first.nativeSessionId, prompt: "what did you just say?" })
  console.log("second", second)
  if (second.nativeSessionId !== first.nativeSessionId) throw new Error("Cursor changed session IDs on the second turn")

  cursorDriver.dispose?.(request.sessionId)
  const third = await cursorDriver.runTurn({
    ...request,
    resumeId: second.nativeSessionId,
    prompt: "What was the exact word you replied with at the start of this conversation?",
    signal: AbortSignal.timeout(150_000),
  })
  console.log("resumed", third)
  const mcp = await cursorDriver.runTurn({
    ...request,
    sessionId: "acp-smoke-mcp",
    prompt: "Call the chunky MCP echo tool with PONG, then report the result.",
    mcp: { url: new URL("/mcp", server.url).href, token, headers: { Authorization: `Bearer ${token}` } },
    signal: AbortSignal.timeout(150_000),
  })
  console.log("mcp", mcp, { echoCalls })
  if (third.nativeSessionId !== first.nativeSessionId) throw new Error("Cursor changed session IDs after loading")
  if (first.finalText.trim() !== "PONG" || !/\bPONG\b/i.test(second.finalText)) throw new Error("Cursor did not reply with and recall PONG")
  if (!/\bPONG\b/i.test(third.finalText)) throw new Error("Cursor did not recall PONG after loading")
  if (!echoCalls || !/\bPONG\b/i.test(mcp.finalText)) throw new Error("Cursor did not call the MCP echo tool with PONG")
} finally {
  cursorDriver.shutdown?.()
  server.stop(true)
  await rm(workspace, { recursive: true, force: true })
}
