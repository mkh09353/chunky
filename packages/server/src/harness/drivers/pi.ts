// Pi's native JSONL RPC mode, with a small extension for Chunky's MCP tools.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { UsageDelta } from "@chunky/protocol"
import type { ModelInfo } from "../../providers/models-catalog.ts"
import { captureOutput, findBinary } from "../jsonrpc.ts"
import { stringifyOutput, TurnEmitter } from "../turn-emitter.ts"
import type { HarnessDriver, HarnessTurnRequest } from "../types.ts"
import { ensurePiExtension } from "./pi-extension.ts"
import { piDialog } from "./hitl-translation.ts"

const IDLE_MS = 15 * 60_000
const MODEL_CACHE_MS = 10 * 60_000

type PiModel = { provider: string; id: string; name: string; reasoning: boolean }
type PiState = { sessionFile?: string; model?: PiModel; thinkingLevel?: string; isStreaming: boolean; isCompacting: boolean }
type PiMessage = {
  role?: string
  stopReason?: string
  errorMessage?: string
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }
}
type PiEvent = {
  type: string
  id?: string
  success?: boolean
  data?: unknown
  error?: string
  message?: PiMessage | string
  messages?: PiMessage[]
  assistantMessageEvent?: { type: string; delta?: string }
  toolCallId?: string
  toolName?: string
  args?: unknown
  result?: { content?: unknown }
  partialResult?: { content?: unknown }
  isError?: boolean
  method?: string
  options?: string[]
  title?: string
  notifyType?: string
  willRetry?: boolean
}

type PiAction =
  | { type: "text" | "reasoning"; delta: string }
  | { type: "toolStart"; id: string; name: string; input: unknown }
  | { type: "toolProgress"; id: string; snapshot: string }
  | { type: "toolEnd"; id: string; name?: string; output: string; ok: boolean }
  | { type: "usage"; usage: UsageDelta }
  | { type: "error"; message: string }
  | { type: "end"; error?: string }

export function translatePiEvent(event: PiEvent): PiAction | undefined {
  switch (event.type) {
    case "message_update": {
      const delta = event.assistantMessageEvent
      if (typeof delta?.delta !== "string") return
      if (delta.type === "text_delta") return { type: "text", delta: delta.delta }
      if (delta.type === "thinking_delta") return { type: "reasoning", delta: delta.delta }
      break
    }
    case "message_end": {
      const message = typeof event.message === "object" ? event.message : undefined
      const usage = message?.role === "assistant" ? message.usage : undefined
      if (usage) return { type: "usage", usage: {
        inputTokens: usage.input, outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
      } }
      break
    }
    case "tool_execution_start":
      if (event.toolCallId && event.toolName) return { type: "toolStart", id: event.toolCallId, name: event.toolName, input: event.args }
      break
    case "tool_execution_update":
      if (event.toolCallId) return { type: "toolProgress", id: event.toolCallId, snapshot: stringifyOutput(event.partialResult?.content) }
      break
    case "tool_execution_end":
      if (event.toolCallId) return {
        type: "toolEnd", id: event.toolCallId, name: event.toolName,
        output: stringifyOutput(event.result?.content), ok: !event.isError,
      }
      break
    case "agent_end":
    case "agent_settled": {
      const last = event.messages?.findLast((message) => message.role === "assistant")
      if (last?.stopReason === "error") return { type: "end", error: last.errorMessage || "Pi provider request failed" }
      return { type: "end" }
    }
    case "extension_error":
    case "error":
      return { type: "error", message: event.error || "Pi reported an error" }
  }
}

type Pending = { resolve: (data: unknown) => void; reject: (error: Error) => void }

class PiRpc {
  readonly child: ChildProcessWithoutNullStreams
  alive = true
  onEvent?: (event: PiEvent) => void
  onClose?: (error: Error) => void
  onQuestion?: (event: PiEvent) => ReturnType<typeof piDialog>
  private nextId = 1
  private pending = new Map<string, Pending>()
  private stderr = ""

  constructor(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    this.child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
    let buffer = ""
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      // Frame on LF only. Literal Unicode line separators are allowed inside JSON strings.
      const lines = (buffer + chunk).split("\n")
      buffer = lines.pop()!
      for (const line of lines) this.handleLine(line)
    })
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })
    this.child.stdin.on("error", (error) => this.fail(error))
    this.child.on("error", (error) => this.fail(error))
    this.child.on("close", (code, signal) => {
      this.fail(new Error(`Pi exited (${signal ?? code})${this.stderr.trim() ? "\n" + this.stderr.trim() : ""}`))
    })
  }

  private fail(error: Error): void {
    if (!this.alive) return
    this.alive = false
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.onClose?.(error)
  }

  private handleLine(line: string): void {
    let event: PiEvent
    try { event = JSON.parse(line) } catch { return }
    if (!this.alive || typeof event?.type !== "string") return
    if (event.type === "response") {
      const pending = event.id ? this.pending.get(event.id) : undefined
      if (event.success) pending?.resolve(event.data)
      else pending?.reject(new Error(event.error || "Pi RPC command failed"))
    } else if (event.type === "extension_ui_request") {
      void this.handleDialog(event).catch((error) => this.onClose?.(error))
      if (event.method === "notify" && event.notifyType === "error") {
        this.onEvent?.({ type: "extension_error", error: typeof event.message === "string" ? event.message : undefined })
      }
    } else {
      this.onEvent?.(event)
    }
  }

  private async handleDialog(event: PiEvent): Promise<void> {
    const reply = await (this.onQuestion?.(event) ?? piDialog(event))
    if (this.alive && reply) this.send({ type: "extension_ui_response", id: event.id, ...reply })
  }

  send(data: Record<string, unknown>): void {
    if (!this.alive) throw new Error("Pi is not running")
    this.child.stdin.write(JSON.stringify(data) + "\n")
  }

  request<T>(type: string, fields: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const id = String(this.nextId++)
    const pending = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try { this.send({ ...fields, type, id }) } catch (error) { reject(error) }
    })
    const timer = setTimeout(() => this.pending.get(id)?.reject(new Error(`Pi ${type} timed out`)), timeoutMs)
    return pending.finally(() => {
      clearTimeout(timer)
      this.pending.delete(id)
    }) as Promise<T>
  }

  kill(): void {
    this.fail(new Error("Pi stopped"))
    if (this.child.exitCode !== null || this.child.signalCode !== null || !this.child.kill("SIGTERM")) return
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 3000)
    this.child.once("exit", () => clearTimeout(timer))
    timer.unref()
  }
}

type LiveSession = {
  rpc: PiRpc
  workspace: string
  mcpKey: string
  /** model|effort this process was launched with (see piModelArgs). */
  modelKey: string
  promptFile: string
  nativeId?: string
  idle?: ReturnType<typeof setTimeout>
  steer?: (text: string) => Promise<boolean>
}

const sessions = new Map<string, LiveSession>()
const turns = new Map<string, symbol>()
const probes = new Set<PiRpc>()
let modelCache: { models: ModelInfo[]; until: number } | undefined
let modelProbe: Promise<ModelInfo[]> | undefined

function piEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.CHUNKY_MCP_URL
  delete env.CHUNKY_MCP_TOKEN
  delete env.CHUNKY_MCP_HEADERS
  delete env.CHUNKY_SYSTEM_APPEND
  delete env.CHUNKY_SYSTEM_APPEND_FILE
  return env
}

function dropSession(id: string, session: LiveSession): void {
  if (sessions.get(id) === session) sessions.delete(id)
  clearTimeout(session.idle)
  session.rpc.kill()
}

/** Pi's RPC set_model / set_thinking_level PERSIST the choice as the user's
 *  global default (~/.pi/agent/settings.json). The --model/--thinking launch
 *  flags configure only this session, so Chunky selects models by (re)spawning
 *  the process — resuming the same session file — instead of RPC setters. */
export function piModelArgs(selection: HarnessTurnRequest["selection"]): string[] {
  const args: string[] = []
  if (selection.model && selection.model !== "default") args.push("--model", selection.model)
  const level = selection.effort === "max" ? "xhigh" : selection.effort
  if (level) args.push("--thinking", level)
  return args
}

function startSession(bin: string, req: HarnessTurnRequest, mcpKey: string, resumeId: string | null): LiveSession {
  const dir = resolve(process.env.CHUNKY_HOME || join(homedir(), ".chunky"), "state", "harness")
  const extension = ensurePiExtension(dir)
  const temp = mkdtempSync(join(tmpdir(), "chunky-pi-"))
  const promptFile = join(temp, "instructions.txt")
  const env = piEnvironment()
  env.CHUNKY_SYSTEM_APPEND_FILE = promptFile
  if (req.mcp) {
    env.CHUNKY_MCP_URL = req.mcp.url
    env.CHUNKY_MCP_TOKEN = req.mcp.token
    env.CHUNKY_MCP_HEADERS = JSON.stringify(req.mcp.headers)
  }
  let rpc: PiRpc
  try {
    rpc = new PiRpc(bin, [
      "--mode", "rpc", "--session-dir", join(dir, "pi-sessions"), "--extension", extension,
      ...(resumeId ? ["--session", resumeId] : []),
      ...piModelArgs(req.selection),
    ], env, req.workspace)
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
  const session: LiveSession = { rpc, workspace: req.workspace, mcpKey, modelKey: piModelArgs(req.selection).join(" "), promptFile, nativeId: resumeId ?? undefined }
  sessions.set(req.sessionId, session)
  rpc.child.once("close", () => {
    if (sessions.get(req.sessionId) === session) sessions.delete(req.sessionId)
    clearTimeout(session.idle)
    rmSync(temp, { recursive: true, force: true })
  })
  return session
}

function modelSlug(model?: PiModel): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined
}

async function prompt(session: LiveSession, req: HarnessTurnRequest, out: TurnEmitter): Promise<void> {
  const { rpc } = session
  const done = Promise.withResolvers<void>()
  const progress = new Map<string, string>()
  let terminalError: string | undefined
  let acknowledged = false
  let active = false
  let continuing = false
  let probe: ReturnType<typeof setTimeout> | undefined
  let checking = false
  const end = new AbortController()
  const signal = AbortSignal.any([end.signal, req.signal])
  rpc.onQuestion = (event) => piDialog(event, req.ask, signal)
  session.steer = async (text) => {
    if (!active || signal.aborted) return false
    await rpc.request("prompt", { message: text, streamingBehavior: "steer" })
    return true
  }

  // Pi 0.73 sends agent_end before restoring idle and before any automatic
  // retry or compaction. Wait for both the prompt acknowledgement and idle.
  function checkIdle() {
    if (!acknowledged || active || continuing || checking || req.signal.aborted) return
    checking = true
    void rpc.request<PiState>("get_state").then((state) => {
      checking = false
      session.nativeId = state.sessionFile
      if (active || continuing || req.signal.aborted) return
      if (state.isStreaming || state.isCompacting) {
        probe = setTimeout(checkIdle, 25)
        return
      }
      if (terminalError) out.error(`Pi: ${terminalError}`)
      done.resolve()
    }).catch(done.reject)
  }

  rpc.onClose = done.reject
  rpc.onEvent = (event) => {
    if (req.signal.aborted) return
    if (event.type === "agent_start") {
      active = true
      continuing = false
    } else if (event.type === "auto_retry_start" || event.type === "compaction_start") {
      continuing = true
    } else if (event.type === "auto_retry_end" || event.type === "compaction_end") {
      continuing = event.willRetry === true
    }
    const action = translatePiEvent(event)
    switch (action?.type) {
      case "text": out.text(action.delta); break
      case "reasoning": out.reasoning(action.delta); break
      case "usage": out.usage(action.usage); break
      case "toolStart": out.toolStart(action.id, action.name, action.input); break
      case "toolProgress": {
        const previous = progress.get(action.id) ?? ""
        progress.set(action.id, action.snapshot)
        const chunk = action.snapshot.startsWith(previous) ? action.snapshot.slice(previous.length) : action.snapshot
        out.toolProgress(action.id, chunk)
        break
      }
      case "toolEnd":
        progress.delete(action.id)
        out.toolEnd(action.id, action.ok, action.output, action.name)
        break
      case "error": out.error(`Pi: ${action.message}`); break
      case "end":
        active = false
        terminalError = action.error ?? (event.type === "agent_settled" ? terminalError : undefined)
        break
    }
    checkIdle()
  }

  try {
    const images = req.images?.map((image) => ({ type: "image", data: image.base64, mimeType: image.mediaType }))
    void rpc.request("prompt", { message: req.prompt, ...(images?.length ? { images } : {}) }).then(() => {
      acknowledged = true
      checkIdle()
    }, done.reject)
    await done.promise
  } finally {
    end.abort()
    clearTimeout(probe)
    rpc.onClose = undefined
    rpc.onEvent = undefined
    rpc.onQuestion = undefined
    session.steer = undefined
  }
}

async function loadModels(): Promise<ModelInfo[]> {
  const bin = await findBinary(["pi"])
  if (!bin) return []
  const rpc = new PiRpc(bin, ["--mode", "rpc", "--no-session", "--offline"], piEnvironment())
  probes.add(rpc)
  try {
    const { models } = await rpc.request<{ models: PiModel[] }>("get_available_models")
    return models.map((model) => ({ id: modelSlug(model)!, name: model.name, reasoning: model.reasoning }))
  } catch {
    return []
  } finally {
    probes.delete(rpc)
    rpc.kill()
  }
}

export const piDriver: HarnessDriver = {
  id: "pi",
  providerId: "pi",
  label: "Pi",
  installHint: "Install with `npm i -g @mariozechner/pi-coding-agent`.",
  binaryNames: ["pi"],
  capabilities: { resume: true, images: true, orchestrationTools: true, interrupt: true, effort: true },
  async detect() {
    const bin = await findBinary(["pi"])
    if (!bin) return { installed: false, auth: "unknown", detail: "pi not found on PATH" }
    const version = (await captureOutput(bin, ["--version"]))?.split("\n").find((line) => /^v?\d+\.\d+\.\d+/.test(line.trim()))?.trim()
    return { installed: true, binaryPath: bin, version, auth: "unknown" }
  },
  async listModels() {
    if (modelCache && Date.now() < modelCache.until) return modelCache.models
    return modelProbe ??= loadModels().then((models) => {
      if (models.length) modelCache = { models, until: Date.now() + MODEL_CACHE_MS }
      return models
    }).finally(() => { modelProbe = undefined })
  },
  async runTurn(req) {
    const { sessionId, signal } = req
    const out = new TurnEmitter(req.emit)
    if (turns.has(sessionId)) throw new Error("A Pi turn is already running for this session")
    const lease = Symbol(sessionId)
    turns.set(sessionId, lease)
    const cancelled = () => signal.aborted || turns.get(sessionId) !== lease
    let session = sessions.get(sessionId)
    let stopping: Promise<void> | undefined
    let interrupted = false
    const onAbort = () => {
      if (!session) return
      const current = session
      stopping = (async () => {
        try {
          // Older Pi versions reject clear_queue without echoing a request ID.
          current.rpc.send({ type: "clear_queue" })
          await current.rpc.request("abort", {}, 2000)
        } catch {
          // Retire the process even if it did not acknowledge the abort.
        } finally {
          dropSession(sessionId, current)
        }
      })()
    }
    try {
      if (!cancelled()) {
        const mcpKey = JSON.stringify(req.mcp)
        let resumeFrom = req.resumeId
        if (session && session.rpc.alive && session.modelKey !== piModelArgs(req.selection).join(" ")) {
          // Model/effort change: relaunch on the same session file.
          resumeFrom = session.nativeId ?? req.resumeId
          dropSession(sessionId, session)
          session = undefined
        }
        if (session && (!session.rpc.alive || session.workspace !== req.workspace || session.mcpKey !== mcpKey
          || !req.resumeId || session.nativeId !== req.resumeId)) {
          dropSession(sessionId, session)
          session = undefined
        }
        if (!session) {
          const bin = await findBinary(["pi"])
          if (!bin) throw new Error("pi not found on PATH")
          if (!cancelled()) session = startSession(bin, req, mcpKey, resumeFrom)
        }
        if (session && !cancelled()) {
          clearTimeout(session.idle)
          signal.addEventListener("abort", onAbort, { once: true })
          writeFileSync(session.promptFile, req.systemAppend, { mode: 0o600 })
          // Install the startup listener before Pi can bind its extensions.
          session.rpc.onEvent = (event) => {
            if (cancelled()) return
            const action = translatePiEvent(event)
            if (action?.type === "error") out.error(`Pi: ${action.message}`)
          }
          const state = await session.rpc.request<PiState>("get_state")
          session.nativeId = state.sessionFile
          if (!cancelled()) await prompt(session, req, out)
        }
      }
    } catch (error) {
      if (!cancelled()) {
        out.error(`Pi: ${error instanceof Error ? error.message : String(error)}`)
        if (session) dropSession(sessionId, session)
      }
    } finally {
      signal.removeEventListener("abort", onAbort)
      if (stopping) await stopping
      interrupted = cancelled()
      if (session && sessions.get(sessionId) === session) {
        session.rpc.onEvent = undefined
        clearTimeout(session.idle)
        const current = session
        session.idle = setTimeout(() => dropSession(sessionId, current), IDLE_MS)
        session.idle.unref()
      }
      if (turns.get(sessionId) === lease) turns.delete(sessionId)
    }
    const nativeSessionId = session?.nativeId ?? req.resumeId
    const finalText = out.finish(interrupted ? "interrupted" : out.errored ? "error" : "complete")
    return { ...(nativeSessionId && existsSync(nativeSessionId) ? { nativeSessionId } : {}), finalText }
  },
  async steer(sessionId, text) {
    return (await sessions.get(sessionId)?.steer?.(text)) ?? false
  },
  dispose(sessionId) {
    turns.delete(sessionId)
    const session = sessions.get(sessionId)
    if (session) dropSession(sessionId, session)
  },
  shutdown() {
    turns.clear()
    for (const [id, session] of sessions) dropSession(id, session)
    for (const rpc of probes) rpc.kill()
  },
}
