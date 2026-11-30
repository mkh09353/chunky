// Chunky's orchestration MCP endpoint for external harnesses. A minimal,
// stateless implementation of MCP's streamable-HTTP transport: every POST is a
// JSON-RPC request (or batch) answered with a plain JSON response, which every
// MCP client must accept. No server-initiated messages are needed.
//
// Identity: each harness session gets a bearer token bound to its Chunky
// session id. The token (not anything in the request body) decides who the
// caller is, so a harness can only act as the thread it is running for.
import { randomBytes } from "node:crypto"
import { ORCHESTRATION_TOOLS } from "./tool-registry.ts"
import { DEFERRED_CORE, harnessTools, mcpInputSchema, parseToolArguments, type McpExposure } from "./features/mcp-surface.ts"

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

interface TokenBinding { sessionId: string; harness: string; exposure: McpExposure; issuedAt: number }
const tokens = new Map<string, TokenBinding>()
const bySession = new Map<string, string>()

let baseUrl: string | null = null

/** index.ts calls this once Bun.serve is listening. */
export function setMcpBaseUrl(url: string): void { baseUrl = url.replace(/\/$/, "") }
export function mcpEndpointUrl(): string {
  if (!baseUrl) throw new Error("orchestration MCP endpoint is not available yet")
  return `${baseUrl}/mcp`
}
export function mcpAvailable(): boolean { return baseUrl != null }

/** Stable per-process token for a session's harness runs. */
export function mcpTokenFor(sessionId: string, harness: string, exposure: McpExposure = "full"): string {
  const key = `${sessionId}:${harness}:${exposure}`
  const existing = bySession.get(key)
  if (existing) return existing
  const token = `chm_${randomBytes(24).toString("base64url")}`
  tokens.set(token, { sessionId, harness, exposure, issuedAt: Date.now() })
  bySession.set(key, token)
  return token
}

export function mcpBindingFor(token: string | null | undefined): TokenBinding | null {
  if (!token) return null
  return tokens.get(token) ?? null
}

/** Everything a harness needs to reach the endpoint as `sessionId`. */
export function mcpServerConfig(sessionId: string, harness: string, exposure: McpExposure = "full"): { url: string; token: string; headers: Record<string, string> } {
  const token = mcpTokenFor(sessionId, harness, exposure)
  return { url: `${mcpEndpointUrl()}?exposure=${exposure}`, token, headers: { Authorization: `Bearer ${token}` } }
}

function exposedTools(exposure: McpExposure) {
  if (exposure === "full") return [...ORCHESTRATION_TOOLS, ...harnessTools("full")]
  return [...ORCHESTRATION_TOOLS.filter((t) => DEFERRED_CORE.has(t.name)), ...harnessTools("deferred")]
}

/** Calls resolve against everything (a harness may call a tool it found via
 *  search directly by name). */
function callableTools() {
  return [...ORCHESTRATION_TOOLS, ...harnessTools("full"), ...harnessTools("deferred")]
}

function toolList(exposure: McpExposure) {
  return exposedTools(exposure).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: mcpInputSchema(t),
    annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, openWorldHint: false },
  }))
}

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }

async function handleOne(msg: JsonRpc, binding: TokenBinding): Promise<unknown | undefined> {
  const id = msg.id
  const isNotification = id === undefined || id === null
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result })
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } })
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[1]
      return reply({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "chunky", title: "Chunky orchestration", version: "1.0.0" },
        instructions:
          "Chunky orchestration tools: delegate work to sub-agent threads on any harness (they report back automatically), search/read/message other threads, and work with personas. Use html_render to show an inline chart, mockup, or page, and html_preview for a workspace HTML file with relative assets.",
      })
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return undefined
    case "ping":
      return reply({})
    case "tools/list":
      return reply({ tools: toolList(binding.exposure) })
    case "tools/call": {
      const name = msg.params?.name as string | undefined
      const tool = callableTools().find((candidate) => candidate.name === name)
      if (!tool) return fail(-32602, `unknown tool: ${name}`)
      try {
        const args = parseToolArguments(tool, msg.params?.arguments ?? {})
        const text = await tool.handler({ sessionId: binding.sessionId }, args)
        return reply({ content: [{ type: "text", text }] })
      } catch (err) {
        return reply({ content: [{ type: "text", text: (err as Error)?.message ?? String(err) }], isError: true })
      }
    }
    case "resources/list":
      return reply({ resources: [] })
    case "prompts/list":
      return reply({ prompts: [] })
    default:
      return isNotification ? undefined : fail(-32601, `method not found: ${msg.method}`)
  }
}

/** Handle a request to ORCHESTRATION_ROUTES.mcp. Auth is checked here (the
 *  server-wide bearer token is NOT accepted; harnesses get per-session tokens). */
export async function handleMcpRequest(req: Request): Promise<Response> {
  // Harness MCP clients never send Origin; a browser always does. Refusing it
  // keeps web pages from driving the endpoint even with a leaked token.
  if (req.headers.get("origin")) return new Response("forbidden", { status: 403 })
  const header = req.headers.get("authorization")
  const token = header?.startsWith("Bearer ") ? header.slice(7) : new URL(req.url).searchParams.get("token")
  const binding = mcpBindingFor(token)
  if (!binding) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } }, { status: 401 })
  if (req.method === "GET") return new Response("SSE stream not supported; use POST", { status: 405, headers: { Allow: "POST, DELETE" } })
  if (req.method === "DELETE") return new Response(null, { status: 200 })
  if (req.method !== "POST") return new Response(null, { status: 405 })
  let body: unknown
  try { body = await req.json() } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400 })
  }
  const headers = { "Content-Type": "application/json", "Mcp-Session-Id": `chunky-${binding.sessionId}` }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleOne(m as JsonRpc, binding)))).filter((r) => r !== undefined)
    return out.length ? new Response(JSON.stringify(out), { headers }) : new Response(null, { status: 202, headers })
  }
  const out = await handleOne(body as JsonRpc, binding)
  return out === undefined ? new Response(null, { status: 202, headers }) : new Response(JSON.stringify(out), { headers })
}
