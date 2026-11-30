// Claude Code harness: the real Claude Code agent (its own tools, CLAUDE.md,
// skills, settings, subagents) driven through @anthropic-ai/claude-agent-sdk.
// Unlike Chunky's `anthropic` provider — which strips Claude Code down to
// Chunky's tool set — this runs Claude Code as-is and adds Chunky's
// orchestration MCP server on top.
import { query, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import {
  anthropicOAuthEnvironment,
  anthropicOAuthReady,
  listAnthropicModels,
  resolveClaudeExecutable,
} from "../../providers/anthropic-sdk.ts"
import type { HarnessDriver, HarnessTurnRequest, HarnessTurnResult } from "../types.ts"
import { captureOutput } from "../jsonrpc.ts"
import { stringifyOutput, TurnEmitter } from "../turn-emitter.ts"
import { claudeUserInput } from "./hitl-translation.ts"
import { usageLimitMessage } from "../../usage-limit.ts"

const MCP_NAME = "chunky"
/** The Claude Code version the bundled SDK was built against. Newer CLIs read
 *  MCP servers over stdin at initialize, which keeps Chunky's per-session
 *  bearer token off the process command line. */
const SDK_CLAUDE_CODE_VERSION = "2.1.332"
let installedVersion: string | undefined

export function versionAtLeast(version: string | undefined, min: string): boolean {
  const a = version?.match(/(\d+)\.(\d+)\.(\d+)/)
  const b = min.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!a || !b) return false
  for (let i = 1; i <= 3; i++) {
    const d = Number(a[i]) - Number(b[i])
    if (d !== 0) return d > 0
  }
  return true
}
const FALLBACK_MODELS = [
  { id: "default", name: "Claude Code default", reasoning: true },
  { id: "opus", name: "Opus (latest)", reasoning: true },
  { id: "sonnet", name: "Sonnet (latest)", reasoning: true },
  { id: "haiku", name: "Haiku (latest)", reasoning: true },
]

type ImageMedia = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

function userMessage(text: string, images?: HarnessTurnRequest["images"]): SDKUserMessage {
  const content: any[] = []
  for (const img of images ?? []) {
    const media = (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(img.mediaType) ? img.mediaType : "image/png") as ImageMedia
    content.push({ type: "image", source: { type: "base64", media_type: media, data: img.base64 } })
  }
  content.push({ type: "text", text })
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage
}

function openPrompt(req: HarnessTurnRequest) {
  const messages: SDKUserMessage[] = [userMessage(req.prompt, req.images)]
  let next = Promise.withResolvers<void>()
  let closed = false
  return {
    async *stream() {
      while (!closed) {
        const message = messages.shift()
        if (message) yield message
        else await next.promise
      }
    },
    steer(text: string) {
      if (closed) return false
      messages.push({ ...userMessage(text), client_composed: true })
      next.resolve()
      next = Promise.withResolvers<void>()
      return true
    },
    close() { closed = true; next.resolve() },
  }
}

const activePrompts = new Map<string, ReturnType<typeof openPrompt>>()

export function claudeCodeOptions(req: HarnessTurnRequest, abortController: AbortController): Options {
  const executable = resolveClaudeExecutable()
  const model = req.selection.model && req.selection.model !== "default" ? req.selection.model : undefined
  return {
    cwd: req.workspace,
    env: anthropicOAuthEnvironment(),
    abortController,
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    mcpServersDelivery: !executable || versionAtLeast(installedVersion, SDK_CLAUDE_CODE_VERSION) ? "initialize" : "argv",
    ...(model ? { model } : {}),
    ...(req.selection.effort ? { effort: req.selection.effort } : {}),
    // Full Claude Code: default tools, user/project/local settings, CLAUDE.md.
    systemPrompt: { type: "preset", preset: "claude_code", ...(req.systemAppend ? { append: req.systemAppend } : {}) },
    settingSources: ["user", "project", "local"],
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    ...(req.ask ? {
      canUseTool: async (name, input, { signal, toolUseID }) => {
        if (name !== "AskUserQuestion") return { behavior: "allow", updatedInput: input, toolUseID }
        const updatedInput = await claudeUserInput(input, req.ask!, signal)
        return updatedInput
          ? { behavior: "allow", updatedInput, toolUseID }
          : { behavior: "deny", message: "No answer received." }
      },
    } : {}),
    includePartialMessages: true,
    persistSession: true,
    ...(req.mcp
      ? {
          mcpServers: {
            [MCP_NAME]: { type: "http", url: req.mcp.url, headers: req.mcp.headers },
          } as Options["mcpServers"],
        }
      : {}),
    ...(req.resumeId ? { resume: req.resumeId } : {}),
  }
}

/** Translate the SDK message stream into Chunky events. Exported for tests. */
export async function translateClaudeCode(messages: AsyncIterable<SDKMessage>, out: TurnEmitter, finishInput?: () => void): Promise<{ sessionId?: string; failed?: string }> {
  let sessionId: string | undefined
  let failed: string | undefined
  // Partial stream state for the current assistant message.
  // With partial messages on, text arrives as deltas BEFORE the complete
  // assistant message; only fall back to the complete message's text blocks
  // when nothing was streamed for it.
  let streamed = false
  const toolInputs = new Map<number, { id: string; name: string; json: string }>()
  for await (const message of messages) {
    const m = message as any
    if (m.session_id && !sessionId) sessionId = m.session_id
    if (m.parent_tool_use_id) continue // Claude Code's own subagents: keep the transcript to the lead
    switch (m.type) {
      case "system":
        if (m.subtype === "init" && m.session_id) sessionId = m.session_id
        break
      case "stream_event": {
        const ev = m.event
        if (ev?.type === "content_block_start" && ev.content_block?.type === "tool_use") {
          toolInputs.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, json: "" })
        } else if (ev?.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta") { out.text(ev.delta.text); streamed = true }
          else if (ev.delta?.type === "thinking_delta") out.reasoning(ev.delta.thinking)
          else if (ev.delta?.type === "input_json_delta") {
            const t = toolInputs.get(ev.index)
            if (t) t.json += ev.delta.partial_json ?? ""
          }
        } else if (ev?.type === "message_start") {
          toolInputs.clear()
          streamed = false
        }
        break
      }
      case "assistant": {
        const content: any[] = m.message?.content ?? []
        if (usageLimitMessage(m.error)) {
          failed = content.map((block) => block.type === "text" ? block.text : "").join("\n").trim() || m.error
          if (!usageLimitMessage(failed)) failed = `${m.error}: ${failed}`
        }
        for (const block of content) {
          if (block.type === "text" && !streamed) out.text(block.text)
          else if (block.type === "tool_use") out.toolStart(block.id, block.name, block.input)
        }
        break
      }
      case "user": {
        const content = m.message?.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type !== "tool_result") continue
            out.toolEnd(block.tool_use_id, !block.is_error, stringifyOutput(block.content))
          }
        }
        break
      }
      case "result": {
        if (m.usage) {
          const u = m.usage
          out.usage({
            inputTokens: u.input_tokens ?? 0,
            outputTokens: u.output_tokens ?? 0,
            cacheReadTokens: u.cache_read_input_tokens ?? 0,
            cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
          })
        }
        if (m.subtype !== "success" || m.is_error) failed = (m.result || (m.errors ?? []).join("; ") || failed || m.subtype) as string
        finishInput?.()
        break
      }
    }
  }
  return { ...(sessionId ? { sessionId } : {}), ...(failed ? { failed } : {}) }
}

export const claudeCodeDriver: HarnessDriver = {
  id: "claude-code",
  providerId: "claude-code",
  label: "Claude Code",
  installHint: "Install with `curl -fsSL https://claude.ai/install.sh | bash`, then run `claude` once to sign in.",
  binaryNames: ["claude"],
  capabilities: { resume: true, images: true, orchestrationTools: true, interrupt: true, effort: true },

  async detect() {
    const bin = resolveClaudeExecutable()
    if (!bin) return { installed: false, auth: "missing", detail: "claude not found on PATH" }
    const version = (await captureOutput(bin, ["--version"], 8000))?.split("\n")[0]?.trim()
    installedVersion = version
    const ready = anthropicOAuthReady()
    return {
      installed: true,
      binaryPath: bin,
      ...(version ? { version } : {}),
      auth: ready ? "ok" : "unknown",
      ...(ready ? {} : { detail: "Claude sign-in not confirmed; run `claude` and /login if turns fail." }),
    }
  },

  async listModels() {
    try {
      const models = await listAnthropicModels()
      return models.length ? [FALLBACK_MODELS[0]!, ...models] : FALLBACK_MODELS
    } catch {
      return FALLBACK_MODELS
    }
  },

  async runTurn(req): Promise<HarnessTurnResult> {
    const out = new TurnEmitter(req.emit)
    const ac = new AbortController()
    const prompt = openPrompt(req)
    const onAbort = () => { prompt.close(); ac.abort() }
    if (req.signal.aborted) return { finalText: out.finish("interrupted") }
    req.signal.addEventListener("abort", onAbort, { once: true })
    try {
      const q = query({ prompt: prompt.stream(), options: claudeCodeOptions(req, ac) })
      activePrompts.set(req.sessionId, prompt)
      try {
        const { sessionId, failed } = await translateClaudeCode(q, out, prompt.close)
        if (failed && !req.signal.aborted) out.error(`Claude Code: ${failed}`)
        const finalText = out.finish(req.signal.aborted ? "interrupted" : failed ? "error" : "complete")
        return { ...(sessionId ? { nativeSessionId: sessionId } : {}), finalText }
      } finally {
        try { q.close() } catch {}
      }
    } catch (err) {
      if (req.signal.aborted) {
        const finalText = out.finish("interrupted")
        return { finalText }
      }
      out.finish("error")
      throw err
    } finally {
      prompt.close()
      if (activePrompts.get(req.sessionId) === prompt) activePrompts.delete(req.sessionId)
      req.signal.removeEventListener("abort", onAbort)
    }
  },
  async steer(sessionId, text) {
    return activePrompts.get(sessionId)?.steer(text) ?? false
  },
}
