// Alternate agent loop for the Anthropic Agent SDK. Claude Code's built-ins and
// filesystem settings are disabled; the only callable tools are in-process MCP
// wrappers around Chunky's own LangChain tools.
import {
  createSdkMcpServer,
  getSessionInfo,
  query,
  tool as sdkTool,
  type Options as AnthropicOptions,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk"
import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { MessageEndReason, UsageDelta } from "@chunky/protocol"
import { Store } from "./store.ts"
import { taggedEmitter, type Emit } from "./event-emitter.ts"
import { buildRepoLessSystemPrompt, buildSystemPrompt } from "./prompt.ts"
import { appBrowserTier } from "./app-browser.ts"
import { hasAppZoo } from "./app-zoo.ts"
import { effectiveSidekickConfig, effectiveSidekickSeats, listSidekickSeats, resolveReviewSelection, sidekickFor, type AgentSelection } from "./providers/registry.ts"
import { ANTHROPIC_SDK_ISOLATION_OPTIONS, anthropicAuthFailureState, anthropicOAuthEnvironment, describeAnthropicAuthFailure, setAnthropicAuthState } from "./providers/anthropic-sdk.ts"
import { isProviderAuthFailure, ProviderAuthError, providerAuthLabel } from "./providers/auth-error.ts"
import { resolveSecretValue } from "./secret-store.ts"
import { promptTokensOf, usageForAnthropicCache, usageFromAnthropicAssistant, usageFromAnthropicResult } from "./usage.ts"
import { cacheModelKey, noteRequest } from "./cache-watch.ts"
import type { CacheContext, InputImage } from "./run.ts"
import { loadAttachmentBase64 } from "./attachments.ts"
import { runtimeWorkspace } from "./workspace.ts"
import { assertSelectionAllowed } from "./incognito.ts"
import { reportStaleRuntime } from "./staleRuntime.ts"
import { bash, bashInputShape } from "./tools/bash.ts"
import { monitor, monitorInputShape } from "./tools/monitor.ts"
import { editInputShape, editTool } from "./tools/edit.ts"
import { fffind, fffindInputShape, ffgrep, ffgrepInputShape } from "./tools/fff.ts"
import {
  createGoalInputShape,
  createGoalTool,
  getGoalInputShape,
  getGoalTool,
  goalBlockedInputShape,
  goalBlockedTool,
  goalCompleteInputShape,
  goalCompleteTool,
} from "./tools/goal.ts"
import { read, readInputShape } from "./tools/read.ts"
import { shipGoal, shipGoalInputShape } from "./tools/ship.ts"
import { sidekick, sidekickInputShape } from "./tools/sidekick.ts"
import { rateDelegate, rateDelegateInputShape } from "./tools/rate-delegate.ts"
import { stopDelegateTool, stopDelegateInputShape } from "./tools/stop-delegate.ts"
import { getDelegateStatusTool, getDelegateStatusInputShape } from "./tools/get-delegate-status.ts"
import { spawnThread, spawnThreadInputShape } from "./tools/spawn-thread.ts"
import { workflow, workflowInputShape } from "./tools/workflow.ts"
import { manageModels, manageModelsInputShape } from "./tools/manage-models.ts"
import { manageProvidersTool, manageProvidersInputShape } from "./tools/manage-providers.ts"
import { request_api_key } from "./tools/request-api-key.ts"
import {
  manageSkillReposTool,
  manageSkillReposInputShape,
} from "./tools/manage-skill-repos.ts"
import {
  loadSkillInputShape,
  loadSkillTool,
  searchSkillsInputShape,
  searchSkillsTool,
} from "./tools/skills.ts"
import { write, writeInputShape } from "./tools/write.ts"
import { asToolRunResult } from "./tools/result.ts"
import { getTaskOutput, getTaskOutputInputShape, killTask, killTaskInputShape } from "./tools/task.ts"
import { hashlineEdit, hashlineRead } from "./tools/hashline/index.ts"
import { hashlineEditInputShape } from "./tools/hashline/types.ts"
import { resolveFileToolProfile, loadSettings, type FileToolProfile } from "./settings.ts"
import { readRepoMemory } from "./memory.ts"
import { remember, rememberInputShape } from "./tools/remember.ts"
import { recall, recallInputShape } from "./tools/recall.ts"
import { updateTodos, updateTodosInputShape } from "./tools/todos.ts"
import { notes, notesInputShape } from "./tools/notes.ts"
import { compact_context, compactContextInputShape, get_context_remaining, getContextRemainingInputShape } from "./tools/context.ts"
import { papercut, papercutInputShape } from "./tools/papercut.ts"
import { review, reviewInputShape } from "./tools/review.ts"
import { browserTools, open_app_browser } from "./tools/browser.ts"
import { zooTools } from "./tools/zoo.ts"
import { getFreshAccessToken, isMcpAuthorized } from "./mcp-auth.ts"
import { ORCHESTRATION_TOOLS } from "./orchestration/tool-registry.ts"
import { sessionForThread } from "./thread-context.ts"

const SERVER_NAME = "chunky"
const ALLOWED_TOOLS = [`mcp__${SERVER_NAME}__*`]
export const CHUNKY_TOOLS = [
  read,
  bash,
  monitor,
  getTaskOutput,
  killTask,
  fffind,
  ffgrep,
  write,
  editTool,
  sidekick,
  rateDelegate,
  stopDelegateTool,
  getDelegateStatusTool,
  spawnThread,
  workflow,
  manageModels,
  manageProvidersTool,
  manageSkillReposTool,
  searchSkillsTool,
  loadSkillTool,
  getGoalTool,
  createGoalTool,
  goalCompleteTool,
  goalBlockedTool,
  shipGoal,
  remember,
  recall,
  updateTodos,
  notes,
  get_context_remaining,
  compact_context,
  papercut,
  review,
  ...browserTools,
  open_app_browser,
  request_api_key,
  ...zooTools,
]
const SDK_TOOL_NAMES = new Set([
  ...CHUNKY_TOOLS.map((chunkyTool) => `mcp__${SERVER_NAME}__${chunkyTool.name}`),
  ...ORCHESTRATION_TOOLS.map((def) => `mcp__${SERVER_NAME}__${def.name}`),
])
const knownSessions = new Set<string>()

/** File tools used by the SDK MCP server. Names intentionally remain read/edit. */
export function anthropicFileTools(profile: FileToolProfile = resolveFileToolProfile()) {
  return profile === "hashline"
    ? { read: hashlineRead, edit: hashlineEdit, editInputShape: hashlineEditInputShape }
    : { read, edit: editTool, editInputShape }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Claude Code requires the SDK `sessionId`/`resume` to be a valid UUID. Root
 * sessions and spawned children already are one (randomUUID), but the always-on
 * advisor runs on a STABLE non-UUID id (`${rootId}:advisor`) for resume
 * continuity, which the subprocess rejects with "Invalid session ID. Must be a
 * valid UUID." (exit 1). Pass UUID thread ids through unchanged; derive a
 * deterministic v5-shaped UUID for any that aren't, so the advisor keeps a stable
 * session identity that resumes across consults and restarts. */
function sdkSessionId(threadId: string): string {
  if (UUID_RE.test(threadId)) return threadId
  const h = createHash("sha256").update(threadId).digest("hex")
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

type QueryFactory = typeof query
type SessionInfoReader = typeof getSessionInfo

export interface AnthropicRunnerDependencies {
  query: QueryFactory
  getSessionInfo: SessionInfoReader
}

const defaultDependencies: AnthropicRunnerDependencies = { query, getSessionInfo }

export async function runChunkyToolForSdk(
  name: string,
  args: unknown,
  invoke: (args: any) => Promise<unknown>,
  emit: ReturnType<typeof taggedEmitter>,
) {
  const id = randomUUID()
  emit({ type: "tool.start", id, name, input: args })
  try {
    const result = asToolRunResult(await invoke(args))
    emit({
      type: "tool.end",
      id,
      ok: result.ok,
      output: result.promptText,
      ...(result.raw !== undefined ? { raw: result.raw } : {}),
    })
    return { content: [{ type: "text" as const, text: result.promptText }], ...(result.ok ? {} : { isError: true }) }
  } catch (err) {
    const output = (err as Error)?.message ?? String(err)
    emit({ type: "tool.end", id, ok: false, output })
    return { content: [{ type: "text" as const, text: output }], isError: true }
  }
}

/** Build an SDK tool handler around a Chunky LangChain tool. Calling invoke()
 * reuses the exact implementation already used by Zen, Grok, and Codex. */
function wrapChunkyTool<Shape extends Record<string, z.ZodTypeAny>>(
  name: string,
  description: string,
  inputShape: Shape,
  invoke: (args: z.infer<z.ZodObject<Shape>>) => Promise<unknown>,
  emit: ReturnType<typeof taggedEmitter>,
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean },
) {
  return sdkTool(
    name,
    description,
    inputShape,
    (args) => runChunkyToolForSdk(name, args, invoke, emit),
    annotations ? { annotations } : undefined,
  )
}

export function createChunkySdkMcpServer(
  callerThreadId: string,
  emitRoot: Emit,
  displayThreadId?: string,
  workspace: string = "/",
  repositoryLess = false,
) {
  const emit = taggedEmitter(emitRoot, displayThreadId)
  const fileTools = anthropicFileTools()
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  // The same RunnableConfig the LangChain runtime would pass: thread identity for
  // session-scoped tools (spawn/goal) plus the run's workspace for fs/search tools.
  const runConfig = { configurable: {
    thread_id: callerThreadId,
    // Marks SDK runs for tools whose behavior depends on the LangChain middleware stack (context budget/compaction).
    runtime: "anthropic-sdk" as const,
    workspace,
    emitToolProgress: (toolCallId: string, chunk: string) => emit({ type: "tool.progress", id: toolCallId, chunk }),
  } }
  const browserTier = appBrowserTier()
  const appBrowserTools = browserTier === "cdp"
    ? [...browserTools, open_app_browser]
    : browserTier === "open" ? [open_app_browser] : []
  const wrappedAppBrowserTools = appBrowserTools.map((browserTool: any) => wrapChunkyTool(
    browserTool.name,
    browserTool.description,
    browserTool.schema.shape,
    (args) => browserTool.invoke(args, runConfig),
    emit,
  ))
  const wrappedRequestApiKey = browserTier ? [wrapChunkyTool(
    request_api_key.name,
    request_api_key.description,
    request_api_key.schema.shape,
    (args) => request_api_key.invoke(args, runConfig),
    emit,
  )] : []
  const wrappedZooTools = (hasAppZoo() ? zooTools : []).map((zooTool: any) => wrapChunkyTool(
    zooTool.name,
    zooTool.description,
    zooTool.schema.shape,
    (args) => zooTool.invoke(args, runConfig),
    emit,
  ))
  return createSdkMcpServer({
    name: SERVER_NAME,
    version: "0.0.0",
    alwaysLoad: true,
    tools: ( [
      wrapChunkyTool(
        fileTools.read.name,
        fileTools.read.description,
        readInputShape,
        (args) => fileTools.read.invoke(args, runConfig),
        emit,
        readOnly,
      ),
      wrapChunkyTool(
        bash.name,
        bash.description,
        bashInputShape,
        (args) => bash.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(monitor.name, monitor.description, monitorInputShape,
        (args) => monitor.invoke(args, runConfig), emit),
      wrapChunkyTool(getTaskOutput.name, getTaskOutput.description, getTaskOutputInputShape,
        (args) => getTaskOutput.invoke(args, runConfig), emit, readOnly),
      wrapChunkyTool(killTask.name, killTask.description, killTaskInputShape,
        (args) => killTask.invoke(args, runConfig), emit),
      wrapChunkyTool(
        fffind.name,
        fffind.description,
        fffindInputShape,
        (args) => fffind.invoke(args, runConfig),
        emit,
        readOnly,
      ),
      wrapChunkyTool(
        ffgrep.name,
        ffgrep.description,
        ffgrepInputShape,
        (args) => ffgrep.invoke(args, runConfig),
        emit,
        readOnly,
      ),
      wrapChunkyTool(
        write.name,
        write.description,
        writeInputShape,
        (args) => write.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(remember.name, remember.description, rememberInputShape, (args) => remember.invoke(args, runConfig), emit),
      wrapChunkyTool(recall.name, recall.description, recallInputShape, (args) => recall.invoke(args, runConfig), emit, readOnly),
      wrapChunkyTool(updateTodos.name, updateTodos.description, updateTodosInputShape, (args) => updateTodos.invoke(args, runConfig), emit),
      wrapChunkyTool(notes.name, notes.description, notesInputShape, (args) => notes.invoke(args, runConfig), emit),
      wrapChunkyTool(get_context_remaining.name, get_context_remaining.description, getContextRemainingInputShape, (args) => get_context_remaining.invoke(args, runConfig), emit, readOnly),
      wrapChunkyTool(compact_context.name, compact_context.description, compactContextInputShape, (args) => compact_context.invoke(args, runConfig), emit),
      wrapChunkyTool(papercut.name, papercut.description, papercutInputShape, (args) => papercut.invoke(args, runConfig), emit),
      ...wrappedRequestApiKey,
      ...wrappedAppBrowserTools,
      ...wrappedZooTools,
      wrapChunkyTool(
        fileTools.edit.name,
        fileTools.edit.description,
        fileTools.editInputShape,
        (args) => fileTools.edit.invoke(args, runConfig),
        emit,
      ),
      // sidekick resolves its ThreadManager from the caller thread exactly like
      // spawn_thread — the default delegation path for Anthropic-runtime leads
      // (Claude/Fable), whose handoffs run the persistent worker side thread.
      wrapChunkyTool(
        sidekick.name,
        sidekick.description,
        sidekickInputShape,
        (args) => sidekick.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(rateDelegate.name, rateDelegate.description, rateDelegateInputShape, (args) => rateDelegate.invoke(args, runConfig), emit),
      wrapChunkyTool(stopDelegateTool.name, stopDelegateTool.description, stopDelegateInputShape, (args) => stopDelegateTool.invoke(args, runConfig), emit),
      wrapChunkyTool(getDelegateStatusTool.name, getDelegateStatusTool.description, getDelegateStatusInputShape, (args) => getDelegateStatusTool.invoke(args, runConfig), emit, readOnly),
      wrapChunkyTool(review.name, review.description, reviewInputShape, (args) => review.invoke(args, runConfig), emit),
      wrapChunkyTool(
        spawnThread.name,
        spawnThread.description,
        spawnThreadInputShape,
        (args) => spawnThread.invoke(args, runConfig),
        emit,
      ),
      // workflow resolves its ThreadManager from the caller thread exactly like
      // spawn_thread — required for workflows-mode goals when the orchestrator
      // runs on the Anthropic SDK runtime (Claude/Fable).
      wrapChunkyTool(
        workflow.name,
        workflow.description,
        workflowInputShape,
        (args) => workflow.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        manageModels.name,
        manageModels.description,
        manageModelsInputShape,
        (args) => manageModels.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        manageProvidersTool.name,
        manageProvidersTool.description,
        manageProvidersInputShape,
        (args) => manageProvidersTool.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        manageSkillReposTool.name,
        manageSkillReposTool.description,
        manageSkillReposInputShape,
        (args) => manageSkillReposTool.invoke(args, runConfig),
        emit,
      ),
      // Lazy Agent Skills — metadata via search, full body only on explicit load.
      wrapChunkyTool(
        searchSkillsTool.name,
        searchSkillsTool.description,
        searchSkillsInputShape,
        (args) => searchSkillsTool.invoke(args, runConfig),
        emit,
        readOnly,
      ),
      wrapChunkyTool(
        loadSkillTool.name,
        loadSkillTool.description,
        loadSkillInputShape,
        (args) => loadSkillTool.invoke(args, runConfig),
        emit,
        { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      ),
      // Goal-mode tools resolve the session from the caller thread the same way
      // spawn_thread does, so goal_complete/goal_blocked reach the right goal.
      wrapChunkyTool(
        getGoalTool.name,
        getGoalTool.description,
        getGoalInputShape,
        (args) => getGoalTool.invoke(args, runConfig),
        emit,
        readOnly,
      ),
      wrapChunkyTool(
        createGoalTool.name,
        createGoalTool.description,
        createGoalInputShape,
        (args) => createGoalTool.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        goalCompleteTool.name,
        goalCompleteTool.description,
        goalCompleteInputShape,
        (args) => goalCompleteTool.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        goalBlockedTool.name,
        goalBlockedTool.description,
        goalBlockedInputShape,
        (args) => goalBlockedTool.invoke(args, runConfig),
        emit,
      ),
      wrapChunkyTool(
        shipGoal.name,
        shipGoal.description,
        shipGoalInputShape,
        (args) => shipGoal.invoke(args, runConfig),
        emit,
      ),
      ...ORCHESTRATION_TOOLS.map((def) => wrapChunkyTool(
        def.name,
        def.description,
        def.shape,
        (args) => def.handler({ sessionId: sessionForThread(callerThreadId) ?? callerThreadId }, args),
        emit,
        def.readOnly ? readOnly : undefined,
      )),
    ] as any),
  })
}

export interface AnthropicRunRequest {
  selection: AgentSelection
  threadId: string
  prompt: string
  /** Pasted attachments (Ctrl+V) for the first turn, sent as image content blocks. */
  images?: InputImage[]
  emit: Emit
  eventThreadId?: string
  freshSession?: boolean
  /** Override the system prompt (e.g. the read-only advisor prompt). */
  systemPrompt?: string
  /** Override which MCP tools are callable (e.g. read-only for the advisor). */
  allowedTools?: string[]
  /** When set, feed the SDK result's token counts to the prompt-cache watch. */
  cache?: CacheContext
  /** Abort the in-flight SDK query (user interrupt). */
  abort?: AbortController
  /** The session's workspace (cwd + tool jail). */
  workspace?: string
  /** Explicit no-repository execution; cwd defaults to home while all tools remain available. */
  repositoryLess?: boolean
  agentsMd?: string | null
  /** Called once the SDK query has been constructed and provider submission has begun. */
  onSubmitted?: () => void
  usageContext?: { sessionId: string; role: "lead" | "sidekick" | "advisor" | "review" | "child"; delegationId?: string | null
    cacheCold?: boolean | null; cacheColdReason?: "idle" | "model-switch" | null; idleMs?: number | null; wakeSource?: string | null; detachedSpawnId?: string | null; turnIndex?: number | null }
}

export async function externalMcpConfig(): Promise<{ servers: Record<string, unknown>; allowedTools: string[]; ids: string[] }> {
  const configured = loadSettings().mcpServers ?? {}
  const servers: Record<string, unknown> = {}
  const ids: string[] = []
  const resolveValues = (values: Record<string, string> = {}) =>
    Object.fromEntries(Object.entries(values).map(([key, value]) => [key, resolveSecretValue(value)]))
  for (const [id, config] of Object.entries(configured)) {
    if (config.enabled === false) continue
    try {
      if (config.type === "stdio") {
        servers[id] = { type: "stdio", command: config.command, args: config.args, env: resolveValues(config.env) }
      } else {
        const headers = resolveValues(config.headers)
        if (config.oauth) headers.Authorization = `Bearer ${await getFreshAccessToken(id)}`
        servers[id] = { type: "http", url: config.url, headers }
      }
      ids.push(id)
    } catch {
      // Unconfigured/unauthorized external MCP servers are absent by design.
    }
  }
  return { servers, ids, allowedTools: ids.map((id) => `mcp__${id}__*`) }
}

export async function buildAnthropicOptions(
  request: Omit<AnthropicRunRequest, "prompt">,
  dependencies: AnthropicRunnerDependencies = defaultDependencies,
): Promise<AnthropicOptions> {
  const { selection, threadId, emit, eventThreadId, freshSession } = request
  const repositoryLess = request.repositoryLess === true
  const workspace = runtimeWorkspace(request.workspace, repositoryLess ? "none" : "repository")
  const sessionId = sdkSessionId(threadId)
  const shouldResume =
    !freshSession &&
    (knownSessions.has(threadId) || Boolean(await dependencies.getSessionInfo(sessionId, { dir: workspace }).catch(() => undefined)))
  const external = await externalMcpConfig()
  return {
    cwd: workspace,
    env: anthropicOAuthEnvironment(),
    ...(request.abort ? { abortController: request.abort } : {}),
    model: selection.model || undefined,
    effort: selection.effort,
    systemPrompt:
      request.systemPrompt ??
      (repositoryLess ? buildRepoLessSystemPrompt : buildSystemPrompt)("edit", false, workspace, {
        fileToolProfile: resolveFileToolProfile(),
        hasSidekick: sidekickFor(selection, request.usageContext?.sessionId) != null,
        hasReview: resolveReviewSelection(request.usageContext?.sessionId) != null,
        appBrowser: appBrowserTier(),
        appZoo: hasAppZoo(),
        sidekickSeats: listSidekickSeats(request.usageContext?.sessionId),
        sidekickConfig: effectiveSidekickConfig(request.usageContext?.sessionId),
        sidekickSeatConfigs: effectiveSidekickSeats(request.usageContext?.sessionId),
        agentsMd: request.agentsMd,
        repoMemory: readRepoMemory(workspace, threadId),
      }),
    ...ANTHROPIC_SDK_ISOLATION_OPTIONS,
    mcpServersDelivery: "initialize",
    mcpServers: {
      [SERVER_NAME]: createChunkySdkMcpServer(threadId, emit, eventThreadId, workspace, repositoryLess),
      ...external.servers,
    },
    allowedTools: request.allowedTools ?? [...ALLOWED_TOOLS, ...external.allowedTools],
    includePartialMessages: true,
    persistSession: true,
    ...(shouldResume ? { resume: sessionId } : { sessionId }),
  }
}

export function assertOAuthOnlyInit(message: Extract<SDKMessage, { type: "system"; subtype: "init" }>): void {
  // Current subscription-backed SDK builds report "none" here because the
  // credential is loaded from Claude's local OAuth session rather than an API
  // key source. Explicit API-key sources remain a hard failure.
  const credentialSource = message.apiKeySource as string
  if (credentialSource !== "oauth" && credentialSource !== "none") {
    throw new Error(`anthropic: expected Claude OAuth, SDK reported credential source "${credentialSource}"`)
  }
  const configuredIds = Object.keys(loadSettings().mcpServers ?? {}).filter((id) => loadSettings().mcpServers?.[id]?.enabled !== false && isMcpAuthorized(id))
  const unexpectedTools = message.tools.filter((name) => !SDK_TOOL_NAMES.has(name) && !configuredIds.some((id) => name.startsWith(`mcp__${id}__`)))
  if (unexpectedTools.length > 0) {
    throw new Error(`anthropic: SDK exposed tools outside Chunky's MCP server: ${unexpectedTools.join(", ")}`)
  }
}

export async function translateAnthropicMessages(
  messages: AsyncIterable<SDKMessage>,
  displayThreadId: string | undefined,
  emitRoot: Emit,
  cache?: CacheContext,
  usageContext?: AnthropicRunRequest["usageContext"],
): Promise<string> {
  const emit = taggedEmitter(emitRoot, displayThreadId)
  let assistantOpen = false
  const textChunks: string[] = []
  let sawInit = false
  let pendingEndReason: MessageEndReason = "complete"
  // Remember SDK-reported failures: if the stream ends having produced NO text,
  // surfacing the failure as a thrown error (instead of returning "") is the
  // only way a delegating caller (sidekick/advisor/spawn) learns what happened.
  let lastErrorDetail: string | null = null
  // One sign-in failure produces up to three SDK signals (assistant error code,
  // failed result, thrown stream error). Surface exactly ONE actionable bubble,
  // remember the verified failure for /api/auth status, and mark the thrown
  // error so callers don't add a generic duplicate.
  let authFailure: string | null = null
  // The assistant error CODE precedes the result whose text is more specific
  // ("Not logged in" vs "token invalid"); hold it until the result or the end.
  let pendingAuthCode: string | null = null
  const noteAuthFailure = (text: string): string => {
    if (authFailure) return authFailure
    authFailure = describeAnthropicAuthFailure(text)
    setAnthropicAuthState(anthropicAuthFailureState(authFailure), authFailure)
    emit({ type: "error", code: "provider-auth", provider: "anthropic", message: `${providerAuthLabel("anthropic")}: ${authFailure}` })
    return authFailure
  }
  // Last SINGLE-request usage seen this turn ≈ the live context size. The
  // `result` totals are cumulative across the whole tool loop and would
  // overstate the context many-fold on tool-heavy turns.
  let lastRequestUsage: UsageDelta | null = null

  const openAssistant = () => {
    if (!assistantOpen) {
      assistantOpen = true
      emit({ type: "message.start", role: "assistant" })
    }
  }
  const closeAssistant = (reason: MessageEndReason = pendingEndReason) => {
    if (assistantOpen) {
      assistantOpen = false
      emit({ type: "message.end", reason })
      pendingEndReason = "complete"
    }
  }
  const appendText = (text: string) => {
    if (!text) return
    openAssistant()
    textChunks.push(text)
    emit({ type: "message.delta", text })
  }

  // Extended-thinking blocks arrive as `thinking_delta` content deltas BEFORE the
  // answer text. Stream them as reasoning.* so the TUI shows a collapsible thought.
  let reasoningOpen = false
  const openReasoning = () => {
    if (!reasoningOpen) {
      reasoningOpen = true
      emit({ type: "reasoning.start" })
    }
  }
  const closeReasoning = () => {
    if (reasoningOpen) {
      reasoningOpen = false
      emit({ type: "reasoning.end" })
    }
  }
  const appendReasoning = (text: string) => {
    if (!text) return
    openReasoning()
    emit({ type: "reasoning.delta", text })
  }

  try {
    for await (const message of messages) {
      if (message.type === "system" && message.subtype === "init") {
        assertOAuthOnlyInit(message)
        sawInit = true
        continue
      }

      if (message.type === "stream_event") {
        const event = message.event as any
        if (event?.type === "content_block_delta" && event?.delta?.type === "text_delta") {
          closeReasoning() // answer text has begun — the thinking block is done
          appendText(event.delta.text ?? "")
        } else if (event?.type === "content_block_delta" && event?.delta?.type === "thinking_delta") {
          appendReasoning(event.delta.thinking ?? "")
        } else if (event?.type === "message_delta") {
          const stopReason = event?.delta?.stop_reason
          pendingEndReason = stopReason === "max_tokens" ? "max_tokens" : "complete"
        } else if (event?.type === "message_stop") {
          closeReasoning()
          closeAssistant()
        }
        continue
      }

      if (message.type === "assistant" && !message.error) {
        const u = usageFromAnthropicAssistant(message)
        if (u && promptTokensOf(u) > 0) {
          // Only accept requests from the selected model (API ids extend the
          // selection id with a date suffix); aux calls (title gen etc.) must
          // not arm the cache watch. Unknown namespace → fall through to the
          // result-based fallback below.
          const key = cache ? cacheModelKey(cache.model) : null
          if (!key || !u.model || u.model.toLowerCase().startsWith(key)) lastRequestUsage = u
        }
      }

      if (message.type === "assistant" && message.error) {
        closeAssistant()
        lastErrorDetail = String(message.error)
        if (isProviderAuthFailure(lastErrorDetail)) pendingAuthCode = lastErrorDetail
        else emit({ type: "error", message: `Anthropic request failed: ${message.error}` })
        continue
      }

      if (message.type === "result") {
        closeAssistant()
        if (message.subtype === "success" && !message.is_error) {
          if (textChunks.length === 0 && message.result) appendText(message.result)
        } else {
          // A "success" result with is_error carries the API error text in
          // `result` (e.g. "Not logged in · Please run /login"); never show it
          // as assistant prose.
          const detail = (message.subtype === "success" ? message.result : message.errors.join("; ")) || pendingAuthCode || message.subtype
          lastErrorDetail = detail
          if (isProviderAuthFailure(detail) || pendingAuthCode) noteAuthFailure(isProviderAuthFailure(detail) ? detail : pendingAuthCode!)
          else emit({ type: "error", message: `Anthropic Agent SDK failed: ${detail}` })
        }
        // Result carries the turn's usage; arm the cache watch with its prompt
        // size so the next turn can detect a cold cache. Works on subscription
        // OAuth too (token counts are reported even when cost is 0).
        // Record the SELECTION id (cache.model), never delta.model: the SDK's
        // modelUsage includes its auxiliary Haiku calls (title generation etc.),
        // and checkCacheCold compares against the next turn's selection id — a
        // haiku or API-format id here manufactures a false "model switch".
        const delta = usageFromAnthropicResult(message as any)
        if (cache) {
          noteRequest(cache.conversationId, lastRequestUsage ?? usageForAnthropicCache(message as any, cache.model), cache.model, Date.now())
        }
        emit({ type: "usage.update", usage: delta })
        if (usageContext) Store.logUsage({ sessionId: usageContext.sessionId, threadId: displayThreadId, role: usageContext.role,
          provider: "anthropic", model: delta.model ?? "unknown", delegationId: usageContext.delegationId,
          inputTokens: delta.inputTokens, outputTokens: delta.outputTokens, reasoningTokens: delta.reasoningTokens, cacheReadTokens: delta.cacheReadTokens, cacheWriteTokens: delta.cacheWriteTokens,
          ...(usageContext.role === "lead" ? { cacheCold: usageContext.cacheCold, cacheColdReason: usageContext.cacheColdReason, idleMs: usageContext.idleMs,
            wakeSource: usageContext.wakeSource, detachedSpawnId: usageContext.detachedSpawnId, turnIndex: usageContext.turnIndex } : {}) })
      }
    }
  } catch (error) {
    closeAssistant((error as Error)?.name === "AbortError" ? "interrupted" : "error")
    // The SDK throws "Claude Code returned an error result: …" after a failed
    // result: same failure, already reported (or report it now, once).
    const text = (error as Error)?.message ?? String(error)
    if (authFailure || ((error as Error)?.name !== "AbortError" && (isProviderAuthFailure(text) || pendingAuthCode))) {
      throw new ProviderAuthError("anthropic", noteAuthFailure(isProviderAuthFailure(text) ? text : pendingAuthCode ?? text), { emitted: true, cause: error })
    }
    throw error
  } finally {
    closeAssistant()
  }

  // An assistant auth code with no result to refine it is still an auth failure.
  if (pendingAuthCode && !authFailure) noteAuthFailure(pendingAuthCode)
  if (!sawInit) throw new Error("anthropic: Agent SDK stream ended before initialization")
  const text = textChunks.join("")
  // A run that produced no text at all is a failure, not a report — throw so the
  // caller returns a real error string instead of a silent empty result.
  if (text.trim() === "" && authFailure) {
    throw new ProviderAuthError("anthropic", `Anthropic Agent SDK run produced no output: ${lastErrorDetail ?? authFailure}`, { emitted: true })
  }
  if (text.trim() === "" && lastErrorDetail) {
    throw new Error(`Anthropic Agent SDK run produced no output: ${lastErrorDetail}`)
  }
  return text
}

// Anthropic accepts base64 image blocks only for these media types; anything
// else (or a missing type) falls back to PNG so the block is never rejected.
const ANTHROPIC_IMAGE_MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const
type AnthropicImageMediaType = (typeof ANTHROPIC_IMAGE_MEDIA_TYPES)[number]

function clampImageMediaType(mediaType: string): AnthropicImageMediaType {
  return (ANTHROPIC_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)
    ? (mediaType as AnthropicImageMediaType)
    : "image/png"
}

/** Plain string prompt (unchanged, resume/cache-friendly) when there are no
 *  images; otherwise a one-shot streaming-input generator yielding a single
 *  multimodal user message (text block + base64 image blocks). */
function anthropicPrompt(
  prompt: string,
  images?: InputImage[],
): string | AsyncIterable<SDKUserMessage> {
  if (!images || images.length === 0) return prompt
  return (async function* (): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          ...(prompt ? [{ type: "text" as const, text: prompt }] : []),
          ...(await Promise.all(images.map(async (i) => {
            try { return { type: "image" as const, source: { type: "base64" as const, media_type: clampImageMediaType(i.mediaType), data: loadAttachmentBase64(i) } } }
            catch { return { type: "text" as const, text: `[Image unavailable: ${i.id}]` } }
          }))),
        ],
      },
    }
  })()
}

export async function runAnthropicAgent(
  request: AnthropicRunRequest,
  dependencies: AnthropicRunnerDependencies = defaultDependencies,
): Promise<string> {
  assertSelectionAllowed(request.usageContext?.sessionId ?? null, request.selection)
  const options = await buildAnthropicOptions(request, dependencies)
  let q: Query | undefined
  try {
    q = dependencies.query({ prompt: anthropicPrompt(request.prompt, request.images), options })
    request.onSubmitted?.()
    const account = await q.accountInfo()
    if (account.apiProvider && account.apiProvider !== "firstParty") {
      throw new Error(`anthropic: Agent SDK is using ${account.apiProvider}, not first-party Claude subscription OAuth`)
    }
    const finalText = await translateAnthropicMessages(
      q,
      request.eventThreadId,
      request.emit,
      request.cache,
      request.usageContext,
    )
    knownSessions.add(request.threadId)
    return finalText
  } catch (error) {
    reportStaleRuntime(error)
    throw error
  } finally {
    q?.close()
  }
}
