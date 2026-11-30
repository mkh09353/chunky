// Codex app-server owns the conversation and tool loop. A single connection
// loads native threads on demand and routes their events to Chunky's turns.
import { execFile } from "node:child_process"
import type { MessageEndReason, UsageDelta } from "@chunky/protocol"
import type { ModelInfo } from "../../providers/models-catalog.ts"
import { captureOutput, findNewestBinary, JsonRpcError, JsonRpcProcess } from "../jsonrpc.ts"

let resolvedBinary: { path: string | undefined; value: Promise<string | null> } | undefined
/** Newest installed codex, resolved once per PATH (CHUNKY_CODEX_PATH wins). */
function codexBinary(): Promise<string | null> {
  if (process.env.CHUNKY_CODEX_PATH) return Promise.resolve(process.env.CHUNKY_CODEX_PATH)
  if (resolvedBinary?.path !== process.env.PATH) {
    resolvedBinary = { path: process.env.PATH, value: findNewestBinary(["codex"]).then((r) => r?.path ?? null) }
  }
  return resolvedBinary!.value
}
import { stringifyOutput, TurnEmitter } from "../turn-emitter.ts"
import type { HarnessDriver, HarnessTurnRequest, HarnessTurnResult } from "../types.ts"
import { codexElicitation, codexUserInput } from "./hitl-translation.ts"
import { requestTimeoutMs } from "../../orchestration/hitl-timeout.ts"

const RPC_TIMEOUT_MS = 30_000
const INTERRUPT_TIMEOUT_MS = 10_000
const MODELS_TTL_MS = 10 * 60_000

function respondToRequest(method: string, params: any): unknown {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "accept" }
    case "item/permissions/requestApproval": {
      const { network, fileSystem } = params.permissions
      return { permissions: { ...(network && { network }), ...(fileSystem && { fileSystem }) }, scope: "turn" }
    }
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: "approved" }
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null }
    case "item/tool/requestUserInput":
      return { answers: {} }
    default:
      throw new JsonRpcError(`method not supported by Chunky: ${method}`, -32601)
  }
}

function toolItem(item: any): { name: string; input: unknown; output: unknown; ok: boolean } | undefined {
  const ok = item.status === undefined || item.status === "completed"
  switch (item.type) {
    case "commandExecution":
      return { name: "bash", input: { command: item.command, cwd: item.cwd }, output: item.aggregatedOutput, ok: ok && (item.exitCode == null || item.exitCode === 0) }
    case "fileChange":
      return { name: "apply_patch", input: { changes: item.changes }, output: item.changes?.map((change: { path: string }) => change.path), ok }
    case "mcpToolCall":
      return {
        name: `mcp:${item.server}.${item.tool}`,
        input: item.arguments,
        output: item.error?.message ?? item.result?.structuredContent ?? item.result?.content,
        ok: ok && !item.error,
      }
    case "dynamicToolCall":
      return { name: item.tool, input: item.arguments, output: item.contentItems, ok: ok && item.success !== false }
    case "collabAgentToolCall":
      return { name: item.tool, input: { prompt: item.prompt, threadIds: item.receiverThreadIds }, output: item.agentsStates, ok }
    case "webSearch":
      return { name: "web_search", input: { query: item.query }, output: item.results ?? item.action ?? item.query, ok }
    case "imageView":
      return { name: "view_image", input: { path: item.path }, output: item.path, ok }
    case "imageGeneration":
      return { name: "image_gen", input: { prompt: item.revisedPrompt }, output: item.failure ?? item.savedPath ?? item.fileId, ok: !item.failure }
  }
}

class TurnNotifications {
  private readonly streamed = new Set<string>()
  private usage?: UsageDelta

  constructor(private readonly out: TurnEmitter, private readonly model?: string) {}

  handle(method: string, params: any): MessageEndReason | undefined {
    const { out } = this
    switch (method) {
      case "item/agentMessage/delta":
        if (params.delta) this.streamed.add(params.itemId)
        out.text(params.delta)
        break
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        if (params.delta) this.streamed.add(params.itemId)
        out.reasoning(params.delta)
        break
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        out.toolProgress(params.itemId, params.delta)
        break
      case "item/started":
      case "item/completed": {
        const item = params.item
        const completed = method === "item/completed"
        if (completed && !this.streamed.has(item.id)) {
          if (item.type === "agentMessage") out.text(item.text)
          if (item.type === "reasoning") out.reasoning((item.summary?.length ? item.summary : item.content)?.join("\n"))
        }
        const tool = toolItem(item)
        if (!tool) break
        if (completed) out.toolEnd(item.id, tool.ok, stringifyOutput(tool.output), tool.name, tool.input)
        else out.toolStart(item.id, tool.name, tool.input)
        break
      }
      case "thread/tokenUsage/updated": {
        // "total" spans the thread. Save only the latest "last" snapshot
        // because Chunky's caller sums every usage.update for the turn.
        const last = params.tokenUsage?.last
        if (!last) break
        const cacheReadTokens = last.cachedInputTokens ?? 0
        const cacheWriteTokens = last.cacheWriteInputTokens ?? 0
        this.usage = {
          inputTokens: Math.max(0, last.inputTokens - cacheReadTokens - cacheWriteTokens),
          outputTokens: last.outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens: last.reasoningOutputTokens,
          ...(this.model ? { model: this.model } : {}),
        }
        break
      }
      case "error":
        if (params.willRetry !== true) out.error(params.error?.message ?? "Codex turn error")
        break
      case "turn/completed":
        switch (params.turn.status) {
          case "completed": return "complete"
          case "interrupted": return "interrupted"
          case "failed":
            if (params.turn.error?.message && params.turn.error.message !== out.errored) out.error(params.turn.error.message)
            else if (!out.errored) out.error("Codex turn failed")
            return "error"
        }
    }
  }

  flushUsage(): void {
    if (this.usage) this.out.usage(this.usage)
  }
}

type ThreadResponse = { thread: { id: string } }
type TurnListener = {
  notify(method: string, params: any): void
  fail(error: Error): void
  done: Promise<MessageEndReason>
  ask(method: string, params: any): unknown
  steer(text: string): Promise<boolean>
}

class CodexServer {
  private readonly loaded = new Map<string, Promise<ThreadResponse>>()
  private readonly sessions = new Map<string, string>()
  private readonly closing = new Map<string, { done: Promise<void>; released: () => void }>()
  private readonly turns = new Map<string, TurnListener>()

  constructor(readonly rpc: JsonRpcProcess) {
    rpc.onRequest = (method, params) => {
      const active = this.turns.get(params?.threadId)
      return active ? active.ask(method, params) : respondToRequest(method, params)
    }
    rpc.onNotification = (method, params) => {
      if (method === "thread/closed") this.threadClosed(params.threadId)
      this.turns.get(params?.threadId)?.notify(method, params)
    }
    rpc.onExit = (code, signal) => this.failTurns(new Error(`Codex app-server exited (${signal ?? code})${rpc.stderrSummary()}`))
  }

  private failTurns(error: Error): void {
    for (const turn of this.turns.values()) turn.fail(error)
    for (const close of this.closing.values()) close.released()
  }

  stop(): void {
    this.rpc.kill()
    this.failTurns(new Error("Codex app-server stopped"))
  }

  private threadClosed(threadId: string): void {
    this.loaded.delete(threadId)
    this.closing.get(threadId)?.released()
    this.turns.get(threadId)?.fail(new Error("Codex thread closed during a turn"))
  }

  async loadThread(req: HarnessTurnRequest, model?: string): Promise<string> {
    const config = req.mcp ? {
      "mcp_servers.chunky.url": req.mcp.url,
      "mcp_servers.chunky.http_headers": req.mcp.headers,
      "mcp_servers.chunky.tool_timeout_sec": Math.ceil(requestTimeoutMs() / 1000) + 30,
    } : {}
    const params = { cwd: req.workspace, model, config, approvalPolicy: "never", sandbox: "danger-full-access" }
    if (!req.resumeId) {
      const response = await this.rpc.request<ThreadResponse>("thread/start", params, RPC_TIMEOUT_MS)
      this.loaded.set(response.thread.id, Promise.resolve(response))
      return response.thread.id
    }

    const threadId = req.resumeId
    await this.closing.get(threadId)?.done.catch(() => {})
    let loaded = this.loaded.get(threadId)
    if (!loaded) {
      loaded = this.resumeThread(threadId, params)
      this.loaded.set(threadId, loaded)
      void loaded.catch(() => this.loaded.delete(threadId))
    }
    return (await loaded).thread.id
  }

  private async resumeThread(threadId: string, overrides: object): Promise<ThreadResponse> {
    const params = { threadId, excludeTurns: true, ...overrides }
    try {
      return await this.rpc.request<ThreadResponse>("thread/resume", params, RPC_TIMEOUT_MS)
    } catch (err) {
      if (!(err instanceof JsonRpcError) || !/\b(?:is archived|codex unarchive)\b/i.test(err.message)) throw err
      await this.rpc.request("thread/unarchive", { threadId }, RPC_TIMEOUT_MS)
      return this.rpc.request<ThreadResponse>("thread/resume", params, RPC_TIMEOUT_MS)
    }
  }

  async runTurn(threadId: string, req: HarnessTurnRequest, model: string | undefined, out: TurnEmitter): Promise<MessageEndReason> {
    this.sessions.set(req.sessionId, threadId)
    // A dispose can start between loadThread resolving and this turn opening.
    if (this.closing.has(threadId)) await this.loadThread({ ...req, resumeId: threadId }, model)
    if (req.signal.aborted) return "interrupted"
    if (this.turns.has(threadId)) throw new Error("A Codex turn is already running for this thread")

    const notifications = new TurnNotifications(out, model)
    let resolve!: (reason: MessageEndReason) => void
    let fail!: (error: Error) => void
    const done = new Promise<MessageEndReason>((yes, no) => { resolve = yes; fail = no })
    let turnId: string | undefined
    let interrupting = false
    let interruptTimer: ReturnType<typeof setTimeout> | undefined
    // Wait for turn/completed before releasing the slot. A new turn/start
    // sent while the previous native turn is active can steer that turn.
    const onAbort = () => {
      if (!turnId || interrupting || !req.signal.aborted || this.turns.get(threadId) !== listener) return
      interrupting = true
      interruptTimer = setTimeout(() => this.stop(), INTERRUPT_TIMEOUT_MS)
      void this.rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_TIMEOUT_MS).catch(() => {
        if (this.turns.get(threadId) === listener) this.stop()
      })
    }
    // Some app-server events arrive before the corresponding RPC response.
    // Match early events to turn/started or replay them after the start reply.
    const early: Array<[string, any]> = []
    const handle: TurnListener["notify"] = (method, params) => {
      const eventTurnId = params.turnId ?? params.turn?.id
      if (!eventTurnId) return
      if (!turnId) {
        early.push([method, params])
        return
      }
      if (turnId !== eventTurnId) return
      const end = notifications.handle(method, params)
      if (end) resolve(end)
    }
    const setTurnId = (id: string) => {
      if (turnId) return
      turnId = id
      for (const [method, params] of early) handle(method, params)
      early.length = 0
      onAbort()
    }
    const listener: TurnListener = {
      notify(method, params) {
        if (method === "turn/started") setTurnId(params.turn.id)
        else handle(method, params)
      },
      fail,
      done,
      ask(method, params) {
        if (req.ask && (!params.turnId || !turnId || params.turnId === turnId)) {
          if (method === "item/tool/requestUserInput") return codexUserInput(params.questions, req.ask, questionSignal)
          if (method === "mcpServer/elicitation/request") return codexElicitation(params, req.ask, questionSignal)
        }
        return respondToRequest(method, params)
      },
      steer: async (text) => {
        if (!turnId || req.signal.aborted) return false
        await this.rpc.request("turn/steer", {
          threadId, expectedTurnId: turnId, input: [{ type: "text", text, text_elements: [] }],
        }, RPC_TIMEOUT_MS)
        return true
      },
    }
    const end = new AbortController()
    const questionSignal = AbortSignal.any([end.signal, req.signal])
    this.turns.set(threadId, listener)
    req.signal.addEventListener("abort", onAbort, { once: true })
    try {
      void this.rpc.request<{ turn: { id: string } }>("turn/start", {
        threadId,
        cwd: req.workspace,
        model,
        effort: req.selection.effort,
        summary: "auto",
        approvalPolicy: "never",
        sandboxPolicy: { type: "dangerFullAccess" },
        ...(req.systemAppend ? { additionalContext: { chunky: { kind: "application", value: req.systemAppend } } } : {}),
        input: [
          { type: "text", text: req.prompt, text_elements: [] },
          ...(req.images ?? []).map((image) => ({ type: "image", url: `data:${image.mediaType};base64,${image.base64}` })),
        ],
      }, RPC_TIMEOUT_MS).then(({ turn }) => setTurnId(turn.id)).catch((err) => {
        fail(err)
        if (!(err instanceof JsonRpcError) && this.turns.get(threadId) === listener) this.stop()
      })
      return await done
    } finally {
      end.abort()
      clearTimeout(interruptTimer)
      req.signal.removeEventListener("abort", onAbort)
      this.turns.delete(threadId)
      notifications.flushUsage()
    }
  }

  async steer(sessionId: string, text: string): Promise<boolean> {
    const thread = this.sessions.get(sessionId)
    return thread ? (await this.turns.get(thread)?.steer(text)) ?? false : false
  }

  async dispose(sessionId: string): Promise<void> {
    const threadId = this.sessions.get(sessionId)
    if (!threadId) return
    this.sessions.delete(sessionId)
    const active = this.turns.get(threadId)
    if (active) await active.done.catch(() => {})
    if ([...this.sessions.values()].includes(threadId) || this.closing.has(threadId) || !this.rpc.alive) return

    let released!: () => void
    const closed = new Promise<void>((resolve) => { released = resolve })
    const done = this.unsubscribe(threadId, closed, released)
    this.closing.set(threadId, { done, released })
    try {
      await done
    } finally {
      this.closing.delete(threadId)
    }
  }

  private async unsubscribe(threadId: string, closed: Promise<void>, released: () => void): Promise<void> {
    const { status } = await this.rpc.request<{ status: string }>("thread/unsubscribe", { threadId }, RPC_TIMEOUT_MS)
    if (status === "unsubscribed") {
      // Unsubscribe can acknowledge before the thread releases its writer.
      const timeout = setTimeout(released, RPC_TIMEOUT_MS)
      await closed
      clearTimeout(timeout)
    }
    this.loaded.delete(threadId)
  }
}

let connection: { server?: CodexServer; ready: Promise<CodexServer> } | undefined

function getServer(): Promise<CodexServer> {
  if (connection && connection.server?.rpc.alive !== false) return connection.ready
  const opening = { ready: start(), server: undefined as CodexServer | undefined }
  connection = opening
  return opening.ready

  async function start(): Promise<CodexServer> {
    try {
      const binary = await codexBinary()
      if (!binary) throw new Error("codex not found on PATH")
      if (connection !== opening) throw new Error("Codex app-server stopped")
      const rpc = new JsonRpcProcess({
        command: binary,
        args: ["app-server"],
        env: { ...process.env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Chunky" },
        label: "Codex app-server",
        omitJsonrpcField: true,
      })
      opening.server = new CodexServer(rpc)
      await rpc.request("initialize", {
        clientInfo: { name: "chunky", title: "Chunky", version: process.env.CHUNKY_VERSION ?? "0.0.0" },
        capabilities: { experimentalApi: true },
      }, RPC_TIMEOUT_MS)
      rpc.notify("initialized")
      return opening.server
    } catch (err) {
      opening.server?.stop()
      if (connection === opening) connection = undefined
      throw err
    }
  }
}

let modelCache: { at: number; models: ModelInfo[] } | undefined
/** Test seam: forget the cached catalog (module state is shared across test files). */
export function resetCodexModelCacheForTests(): void { modelCache = undefined }
let modelRequest: Promise<ModelInfo[]> | undefined

async function discoverModels(): Promise<ModelInfo[]> {
  const { rpc } = await getServer()
  const models: ModelInfo[] = []
  let cursor: string | null = null
  do {
    const page: { data: Array<{ id: string; model: string; displayName: string }>; nextCursor: string | null } =
      await rpc.request("model/list", cursor ? { cursor } : {}, RPC_TIMEOUT_MS)
    models.push(...page.data.map((entry) => ({ id: entry.model || entry.id, name: entry.displayName, reasoning: true })))
    cursor = page.nextCursor
  } while (cursor)
  modelCache = { at: Date.now(), models }
  return models
}

export const codexDriver: HarnessDriver = {
  id: "codex",
  providerId: "codex-cli",
  label: "Codex",
  installHint: "Install with `npm i -g @openai/codex` (or brew install codex), then `codex login`.",
  binaryNames: ["codex"],
  capabilities: { resume: true, images: true, orchestrationTools: true, interrupt: true, effort: true },

  async detect() {
    const binary = await codexBinary()
    if (!binary) return { installed: false, auth: "missing", detail: "codex not found on PATH" }
    const [versionOutput, login] = await Promise.all([
      captureOutput(binary, ["--version"]),
      new Promise<{ ok: boolean; detail: string }>((resolve) => {
        execFile(binary, ["login", "status"], { timeout: 8000 }, (err, stdout, stderr) => {
          const detail = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n")
          resolve({ ok: !err || /^Logged in\b/im.test(detail), detail: detail || err?.message || "" })
        })
      }),
    ])
    const version = versionOutput?.split("\n").find((line) => line.startsWith("codex-cli ")) ?? versionOutput ?? undefined
    return {
      installed: true,
      binaryPath: binary,
      version,
      auth: login.ok ? "ok" : "missing",
      ...(login.ok ? {} : { detail: login.detail || "Run `codex login` to sign in." }),
    }
  },

  async listModels() {
    if (modelCache && Date.now() - modelCache.at < MODELS_TTL_MS) return modelCache.models
    modelRequest ??= discoverModels().catch(() => []).finally(() => { modelRequest = undefined })
    return modelRequest
  },

  async runTurn(req): Promise<HarnessTurnResult> {
    const out = new TurnEmitter(req.emit)
    const model = req.selection.model === "default" ? undefined : req.selection.model
    let nativeSessionId = req.resumeId ?? undefined
    let reason: MessageEndReason = "interrupted"
    try {
      if (!req.signal.aborted) {
        const server = await getServer()
        if (!req.signal.aborted) {
          nativeSessionId = await server.loadThread(req, model)
          reason = await server.runTurn(nativeSessionId, req, model, out)
        }
      }
    } catch (err) {
      if (!req.signal.aborted) {
        reason = "error"
        const message = err instanceof JsonRpcError && err.code === -32600 && err.message.includes("already has an active writer")
          ? "This thread is open in another Codex client. Close that conversation there before resuming it in Chunky."
          : err instanceof Error ? err.message : String(err)
        out.error(message)
      }
    }
    const finalText = out.finish(req.signal.aborted ? "interrupted" : reason)
    return { ...(nativeSessionId ? { nativeSessionId } : {}), finalText }
  },

  dispose(sessionId) {
    void connection?.server?.dispose(sessionId).catch(() => {})
  },

  async steer(sessionId, text) {
    return (await connection?.server?.steer(sessionId, text)) ?? false
  },

  shutdown() {
    const server = connection?.server
    connection = undefined
    server?.stop()
  },
}
