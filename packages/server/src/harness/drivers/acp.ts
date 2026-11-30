// ACP harnesses own their agent loop and transcript. Chunky keeps the stdio
// connection alive between turns and projects ACP session updates into events.
import type { MessageEndReason, UsageDelta } from "@chunky/protocol"
import { version } from "../../../../../package.json"
import type { ModelInfo } from "../../providers/models-catalog.ts"
import { captureOutput, JsonRpcError, JsonRpcProcess } from "../jsonrpc.ts"
import type { HarnessDetection, HarnessDriver, HarnessTurnRequest, HarnessTurnResult } from "../types.ts"
import { stringifyOutput, TurnEmitter } from "../turn-emitter.ts"
import { usageLimitMessage } from "../../usage-limit.ts"

const STARTUP_TIMEOUT_MS = 30_000
const AUTH_TIMEOUT_MS = 60_000
const CANCEL_TIMEOUT_MS = 2_000
const IDLE_TIMEOUT_MS = 15 * 60_000

interface InitializeResult {
  protocolVersion: number
  agentCapabilities?: {
    loadSession?: boolean
    mcpCapabilities?: { http?: boolean }
    sessionCapabilities?: { resume?: object }
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } }
  }
  authMethods?: { id: string }[]
}

interface ModelChoice {
  value: string
  name: string
}

interface ConfigOption {
  id: string
  category?: string
  currentValue?: string
  options?: (ModelChoice | { options: ModelChoice[] })[]
}

interface SessionConfiguration {
  configOptions?: ConfigOption[]
  models?: { currentModelId?: string; availableModels?: { modelId: string; name: string }[] }
}

interface SessionState extends SessionConfiguration {
  sessionId: string
  prefixInstructions: boolean
}

interface Connection {
  workspace: string
  active: boolean
  rpc?: JsonRpcProcess
  state?: SessionState
  idle?: ReturnType<typeof setTimeout>
}

interface SessionUpdate {
  sessionUpdate: string
  content?: { type: string; text?: string } | { type: string; content?: { type: string; text?: string } }[]
  toolCallId?: string
  title?: string
  kind?: string
  status?: string
  rawInput?: unknown
  rawOutput?: unknown
  usage?: ReportedUsage
  inputTokens?: number
  outputTokens?: number
  configOptions?: ConfigOption[]
}

interface ReportedUsage {
  inputTokens?: number
  outputTokens?: number
  thoughtTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function usageDelta(usage: ReportedUsage): UsageDelta | undefined {
  const inputTokens = tokenCount(usage.inputTokens)
  const outputTokens = tokenCount(usage.outputTokens)
  const reasoningTokens = tokenCount(usage.thoughtTokens)
  const cacheReadTokens = tokenCount(usage.cachedReadTokens)
  const cacheWriteTokens = tokenCount(usage.cachedWriteTokens)
  if ([inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens].every((value) => value === undefined)) return
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  }
}

function textContent(content: SessionUpdate["content"]): string {
  if (!Array.isArray(content)) return content?.type === "text" && typeof content.text === "string" ? content.text : ""
  return content.flatMap((block) => block?.type === "content" && block.content?.type === "text" && typeof block.content.text === "string" ? [block.content.text] : []).join("\n")
}

function updateTranslator(out: TurnEmitter) {
  const completedTools = new Set<string>()
  let streamedUsage = false
  return {
    update(update: SessionUpdate) {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          out.text(textContent(update.content))
          break
        case "agent_thought_chunk":
          out.reasoning(textContent(update.content))
          break
        case "tool_call":
        case "tool_call_update": {
          const id = update.toolCallId
          if (!id || completedTools.has(id)) break
          const name = update.title?.trim() || update.kind || "Tool"
          if (update.sessionUpdate === "tool_call") out.toolStart(id, name, update.rawInput)
          const output = textContent(update.content) || stringifyOutput(update.rawOutput)
          if (update.status === "completed" || update.status === "failed") {
            completedTools.add(id)
            out.toolEnd(id, update.status === "completed", output, name, update.rawInput)
          } else if (update.status === "in_progress" && output) {
            out.toolStart(id, name, update.rawInput)
            out.toolProgress(id, output)
          }
          break
        }
        case "usage_update": {
          const delta = usageDelta(update.usage ?? update)
          if (delta) {
            streamedUsage = true
            out.usage(delta)
          }
          break
        }
      }
    },
    finishUsage(usage: ReportedUsage | undefined) {
      const delta = usage && !streamedUsage ? usageDelta(usage) : undefined
      if (delta) out.usage(delta)
    },
  }
}

interface AcpDriverOptions extends Pick<HarnessDriver, "id" | "providerId" | "label" | "installHint" | "binaryNames"> {
  binaryNames: string[]
  findBinary(): Promise<string | null>
  args: string[]
  env?: NodeJS.ProcessEnv
  authMethodId?: string
  authenticateEagerly?: boolean
  detectAuth?(binary: string): Promise<Pick<HarnessDetection, "auth" | "detail">>
  listModels?(binary: string): Promise<ModelInfo[]>
  resolveModel?(model: string, choices: ModelChoice[]): string
  resumeMethod?: "resume"
  systemPromptExtension?: "antigravity"
}

function stopReason(reason: string | undefined): MessageEndReason {
  switch (reason) {
    case "cancelled": return "interrupted"
    case "max_tokens": return "max_tokens"
    case "refusal": return "error"
    default: return "complete"
  }
}

async function configureSession(
  rpc: JsonRpcProcess,
  state: SessionState,
  selection: HarnessTurnRequest["selection"],
  resolveModel: AcpDriverOptions["resolveModel"],
) {
  const setConfig = async (option: ConfigOption, value: string) => {
    if (value === option.currentValue) return
    const result = await rpc.request<SessionConfiguration>("session/set_config_option", {
      sessionId: state.sessionId, configId: option.id, value,
    }, STARTUP_TIMEOUT_MS)
    option.currentValue = value
    if (result?.configOptions) state.configOptions = result.configOptions
  }

  const model = selection.model
  if (model && model !== "default") {
    const option = state.configOptions?.find(({ id, category }) => id === "model" || category === "model")
    if (option) {
      const choices = option.options?.flatMap((choice) => "value" in choice ? [choice] : choice.options) ?? []
      await setConfig(option, resolveModel?.(model, choices) ?? model)
    } else if (state.models) {
      const choices = state.models.availableModels?.map(({ modelId, name }) => ({ value: modelId, name })) ?? []
      const modelId = resolveModel?.(model, choices) ?? model
      if (modelId !== state.models.currentModelId) {
        await rpc.request("session/set_model", { sessionId: state.sessionId, modelId }, STARTUP_TIMEOUT_MS)
        state.models.currentModelId = modelId
      }
    }
  }
  const effort = state.configOptions?.find(({ id, category }) =>
    category === "thought_level" || id === "effort" || id === "thinking" || id === "reasoning_effort"
  )
  if (effort && selection.effort) await setConfig(effort, selection.effort)
}

function authRequired(error: unknown): boolean {
  return error instanceof JsonRpcError && (error.code === -32000 || /authentication required/i.test(error.message))
}

export function createAcpDriver(options: AcpDriverOptions): HarnessDriver {
  const { id, providerId, label, installHint, binaryNames } = options
  const connections = new Map<string, Connection>()
  const defaultModels: ModelInfo[] = [{ id: "default", name: `${label} default`, reasoning: false }]

  function dispose(sessionId: string, connection = connections.get(sessionId)): void {
    if (!connection || connections.get(sessionId) !== connection) return
    connections.delete(sessionId)
    clearTimeout(connection.idle)
    connection.rpc?.kill()
  }

  async function connect(connection: Connection, req: HarnessTurnRequest): Promise<JsonRpcProcess> {
    const command = await options.findBinary()
    if (connections.get(req.sessionId) !== connection) throw new Error(`${label} session was disposed`)
    if (!command) throw new Error(`${label} is not installed. ${installHint}`)
    const rpc = new JsonRpcProcess({ command, args: options.args, cwd: req.workspace, env: options.env, label })
    connection.rpc = rpc
    rpc.onExit = () => {
      clearTimeout(connection.idle)
      if (connections.get(req.sessionId) === connection) connections.delete(req.sessionId)
    }
    return rpc
  }

  async function setup(rpc: JsonRpcProcess, req: HarnessTurnRequest): Promise<SessionState> {
    const initial = await rpc.request<InitializeResult>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "chunky", title: "Chunky", version },
    }, STARTUP_TIMEOUT_MS)
    const capabilities = initial?.agentCapabilities
    const methodId = initial?.authMethods?.find((method) => method.id === options.authMethodId)?.id
      ?? initial?.authMethods?.[0]?.id
    let authenticated = false
    const authenticate = async (methodId: string) => {
      await rpc.request("authenticate", { methodId }, AUTH_TIMEOUT_MS)
      authenticated = true
    }
    if (options.authenticateEagerly && methodId) await authenticate(methodId)
    const setupRequest = async <T>(method: string, params: object) => {
      try {
        return await rpc.request<T>(method, params, STARTUP_TIMEOUT_MS)
      } catch (error) {
        if (authenticated || !methodId || !authRequired(error)) throw error
        await authenticate(methodId)
        return await rpc.request<T>(method, params, STARTUP_TIMEOUT_MS)
      }
    }

    const mcpServers = req.mcp && capabilities?.mcpCapabilities?.http === true
      ? [{
          type: "http", name: "chunky", url: req.mcp.url,
          headers: [{ name: "Authorization", value: req.mcp.headers.Authorization ?? `Bearer ${req.mcp.token}` }],
        }]
      : []
    const systemPrompt = req.systemAppend && options.systemPromptExtension === "antigravity"
      && capabilities?._meta?.antigravity?.systemPrompt?.append === true
    const params = {
      cwd: req.workspace,
      mcpServers,
      ...(systemPrompt ? { _meta: { antigravity: { systemPrompt: { append: req.systemAppend } } } } : {}),
    }
    const resumeMethod = options.resumeMethod === "resume" || (capabilities?.loadSession !== true && capabilities?.sessionCapabilities?.resume)
      ? "session/resume"
      : capabilities?.loadSession === true ? "session/load" : undefined
    if (req.resumeId && resumeMethod) {
      try {
        const config = await setupRequest<SessionConfiguration>(resumeMethod, { ...params, sessionId: req.resumeId })
        return { ...config, sessionId: req.resumeId, prefixInstructions: false }
      } catch (error) {
        if (!rpc.alive || req.signal.aborted || authRequired(error)) throw error
      }
    }
    const created = await setupRequest<SessionConfiguration & { sessionId: string }>("session/new", params)
    if (typeof created?.sessionId !== "string" || !created.sessionId) throw new Error(`${label} did not return an ACP session ID`)
    return { ...created, prefixInstructions: !systemPrompt }
  }

  return {
    id, providerId, label, installHint, binaryNames,
    capabilities: { resume: true, images: true, orchestrationTools: true, interrupt: true, effort: false },

    async detect() {
      const binaryPath = await options.findBinary()
      if (!binaryPath) return { installed: false, auth: "missing", detail: `${options.binaryNames.join(" / ")} not found` }
      const [output, auth] = await Promise.all([
        captureOutput(binaryPath, ["--version"], 8_000, options.env),
        options.detectAuth?.(binaryPath) ?? { auth: "unknown" as const },
      ])
      const version = output?.split("\n")[0]?.trim()
      return { installed: true, binaryPath, ...(version ? { version } : {}), ...auth }
    },

    async listModels() {
      const models = options.listModels ? await options.findBinary().then((binary) => binary ? options.listModels!(binary) : []) : []
      return [...defaultModels, ...models.filter((model) => model.id !== "default")]
    },

    async runTurn(req): Promise<HarnessTurnResult> {
      const out = new TurnEmitter(req.emit)
      if (req.signal.aborted) return { finalText: out.finish("interrupted") }
      const cached = connections.get(req.sessionId)
      if (cached?.active) throw new Error(`${label} already has a turn running for this session`)
      if (cached && (!cached.rpc?.alive || cached.workspace !== req.workspace || (req.resumeId && req.resumeId !== cached.state?.sessionId))) {
        dispose(req.sessionId, cached)
      }
      const connection = connections.get(req.sessionId) ?? { workspace: req.workspace, active: false }
      clearTimeout(connection.idle)
      connection.active = true
      connections.set(req.sessionId, connection)

      const translator = updateTranslator(out)
      let promptRequest: Promise<{ stopReason?: string; usage?: ReportedUsage }> | undefined
      let prompting = false
      const run = async (): Promise<MessageEndReason> => {
        const rpc = connection.rpc ?? await connect(connection, req)
        rpc.onRequest = (method, params) => {
          if (method !== "session/request_permission") throw new JsonRpcError(`method not supported by Chunky: ${method}`, -32601)
          const choices: { kind: string; optionId: string }[] = params?.options ?? []
          const selected = req.signal.aborted ? undefined
            : choices.find((choice) => choice.kind === "allow_always") ?? choices.find((choice) => choice.kind === "allow_once")
          return { outcome: selected ? { outcome: "selected", optionId: selected.optionId } : { outcome: "cancelled" } }
        }
        const state = connection.state ?? await setup(rpc, req)
        connection.state = state
        rpc.onNotification = (method, params) => {
          if (method !== "session/update" || params?.sessionId !== state.sessionId || !params.update) return
          const update: SessionUpdate = params.update
          if (update.sessionUpdate === "config_option_update" && update.configOptions) state.configOptions = update.configOptions
          if (prompting && !req.signal.aborted) translator.update(update)
        }
        await configureSession(rpc, state, req.selection, options.resolveModel)
        if (req.signal.aborted) return "interrupted"

        const prompt = [
          { type: "text", text: state.prefixInstructions && req.systemAppend
            ? `<chunky_instructions>\n${req.systemAppend}\n</chunky_instructions>\n\n${req.prompt}`
            : req.prompt },
          ...(req.images ?? []).map(({ mediaType, base64 }) => ({ type: "image", mimeType: mediaType, data: base64 })),
        ]
        state.prefixInstructions = false
        prompting = true
        promptRequest = rpc.request("session/prompt", { sessionId: state.sessionId, prompt })
        const response = await promptRequest
        if (!req.signal.aborted) translator.finishUsage(response?.usage)
        return stopReason(response?.stopReason)
      }

      let cancelTimer: ReturnType<typeof setTimeout> | undefined
      let finalText: string | undefined
      let interrupt!: () => void
      const interrupted = new Promise<"interrupted">((resolve) => {
        interrupt = () => {
          const rpc = connection.rpc
          const sessionId = connection.state?.sessionId
          if (rpc?.alive && sessionId) rpc.notify("session/cancel", { sessionId })
          finalText = out.finish("interrupted")
          if (promptRequest && rpc?.alive) {
            // ACP should settle the cancelled prompt before this process takes another turn.
            cancelTimer = setTimeout(() => dispose(req.sessionId, connection), CANCEL_TIMEOUT_MS)
            void promptRequest.then(() => resolve("interrupted"), () => {
              dispose(req.sessionId, connection)
              resolve("interrupted")
            })
          } else {
            dispose(req.sessionId, connection)
            resolve("interrupted")
          }
        }
      })
      req.signal.addEventListener("abort", interrupt, { once: true })
      try {
        const reason = await Promise.race([run(), interrupted])
        const text = finalText ?? out.finish(reason)
        const limit = reason === "error" ? usageLimitMessage(text) : undefined
        if (limit) out.error(limit)
        return { nativeSessionId: connection.state?.sessionId, finalText: text }
      } catch (error) {
        if (req.signal.aborted) return { nativeSessionId: connection.state?.sessionId, finalText: finalText ?? out.finish("interrupted") }
        dispose(req.sessionId, connection)
        out.finish("error")
        throw error
      } finally {
        clearTimeout(cancelTimer)
        req.signal.removeEventListener("abort", interrupt)
        if (connection.rpc) {
          connection.rpc.onNotification = () => {}
          connection.rpc.onRequest = (method) => {
            if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } }
            throw new JsonRpcError(`method not supported by Chunky: ${method}`, -32601)
          }
        }
        connection.active = false
        if (connections.get(req.sessionId) === connection) {
          connection.idle = setTimeout(() => dispose(req.sessionId, connection), IDLE_TIMEOUT_MS)
          connection.idle.unref()
        }
      }
    },

    dispose,
    shutdown() {
      for (const sessionId of connections.keys()) dispose(sessionId)
    },
  }
}
