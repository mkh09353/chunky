import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Pi resolves typebox from its own installation when it loads this file.
const source = String.raw`import { Type } from "typebox"
import { readFile } from "node:fs/promises"
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent"

const protocol = "2025-06-18"

export default function (pi: ExtensionAPI) {
  const promptFile = process.env.CHUNKY_SYSTEM_APPEND_FILE
  const endpoint = process.env.CHUNKY_MCP_URL
  const token = process.env.CHUNKY_MCP_TOKEN

  pi.on("before_agent_start", async (event) => {
    const instructions = promptFile ? await readFile(promptFile, "utf8") : ""
    const toolNote = endpoint && token
      ? "In Pi, Chunky's orchestration tools are registered with the chunky_ prefix (for example, chunky_delegate_task)."
      : ""
    const append = [instructions, toolNote].filter(Boolean).join("\n\n")
    if (append) return { systemPrompt: event.systemPrompt + "\n\n" + append }
  })

  if (!endpoint || !token) return
  const headers = new Headers(JSON.parse(process.env.CHUNKY_MCP_HEADERS ?? "{}"))
  headers.set("Authorization", "Bearer " + token)
  headers.set("Content-Type", "application/json")
  headers.set("Accept", "application/json, text/event-stream")
  headers.set("MCP-Protocol-Version", protocol)
  let nextId = 1

  async function request(method: string, params: unknown, signal?: AbortSignal) {
    const notification = method === "notifications/initialized"
    const response = await fetch(endpoint!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: nextId++ }), method, params }),
      signal,
    })
    if (!response.ok) throw new Error("Chunky MCP " + method + " failed (HTTP " + response.status + ")")
    const session = response.headers.get("Mcp-Session-Id")
    if (session) headers.set("Mcp-Session-Id", session)
    if (notification) return
    const reply = await response.json()
    if (reply.error) throw new Error(reply.error.message)
    return reply.result
  }

  pi.on("session_start", async () => {
    const signal = AbortSignal.timeout(10_000)
    const init = await request("initialize", {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: "chunky-pi", version: "1.0.0" },
    }, signal)
    headers.set("MCP-Protocol-Version", init.protocolVersion ?? protocol)
    await request("notifications/initialized", {}, signal)
    let cursor: string | undefined
    do {
      const page = await request("tools/list", cursor ? { cursor } : {}, signal)
      for (const tool of page.tools) {
        const name = "chunky_" + tool.name
        pi.registerTool({
          name,
          label: name,
          description: tool.description ?? tool.name,
          parameters: Type.Unsafe({ type: "object", properties: {}, ...tool.inputSchema }),
          async execute(_id, args, signal) {
            const result = await request("tools/call", { name: tool.name, arguments: args }, signal)
            const content = result.content.filter((part: { type: string }) => part.type === "text")
            if (result.isError) throw new Error(content.map((part: { text: string }) => part.text).join("\n") || "Chunky MCP tool failed")
            return { content, details: {} }
          },
        })
      }
      cursor = page.nextCursor
    } while (cursor)
  })
}
`

export function ensurePiExtension(dir: string): string {
  const path = join(dir, "pi-chunky-extension.ts")
  try {
    if (readFileSync(path, "utf8") === source) return path
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  mkdirSync(dir, { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, source, { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
  return path
}
