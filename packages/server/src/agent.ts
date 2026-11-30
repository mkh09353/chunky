// Agent wiring. The model comes from the provider registry (resolveModel), and
// agent construction is a factory (buildAgent) so the threads work can rebuild
// it per provider. Durable state via a SQLite checkpointer.
//
// LEAN HARNESS: we call `createAgent` from `langchain` directly — the same
// primitive `createDeepAgent` wraps — instead of `createDeepAgent`. This sheds
// DeepAgents' heavy defaults (BASE_AGENT_PROMPT, write_todos, the 6 verbose
// filesystem tools, the `task` tool) and replaces them with a compact system
// prompt and core tool set that operate directly
// on the run's workspace (resolved per-call from `configurable.workspace`) via
// node:fs. Checkpointer, streaming, threads, and providers are all unchanged —
// only the agent-construction call differs.
import { tool } from "@langchain/core/tools"
import { z } from "zod"
import { createAgent, createMiddleware } from "langchain"
import { chunkyCompactionMiddleware, isCodexContextProvider } from "./compaction.ts"
import { stripInlineImages } from "./inline-images.ts"
import { CODEX_DEFAULT_MODEL } from "./providers/codex.ts"
import {
  activeSelection,
  advisorFor,
  resolveReviewSelection,
  listSidekickSeats,
  effectiveSidekickConfig,
  effectiveSidekickSeats,
  resolveModel,
  selectionSignature,
  sidekickFor,
  type AgentSelection,
} from "./providers/registry.ts"
import { sessionForThread, threadContextFor } from "./thread-context.ts"
import { LAUNCH_WORKSPACE } from "./workspace.ts"
import { RemoveMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"
import { Store } from "./store.ts"
import { snapshotSessionTasks } from "./tasks.ts"
import { runningDetachedSpawnSummaries } from "./detached-spawns.ts"
import { todoSummary } from "./todos.ts"
import { formatContextWindowBlock, formatSystemReminder } from "./system-reminder.ts"
import { activeSidekickSummaries, runningChildSummaries } from "./threads.ts"
import { ADVISOR_SYSTEM_PROMPT, REVIEW_SYSTEM_PROMPT, sidekickSystemPrompt, buildRepoLessSystemPrompt, buildSystemPrompt, type EditToolName } from "./prompt.ts"
import {
  buildToolSearchMiddleware,
  portableToolSetFor,
  supportsNativeToolSearch,
  toolSearchMiddlewareConfigFor,
} from "./tool-search.ts"
import { applyPatch } from "./tools/apply-patch.ts"
import { bash } from "./tools/bash.ts"
import { notes } from "./tools/notes.ts"
import { compact_context, get_context_remaining } from "./tools/context.ts"
import { codexContextTools } from "./tools/codex-context.ts"
import { editTool } from "./tools/edit.ts"
import { fffind, ffgrep } from "./tools/fff.ts"
import { goto_definition, find_references } from "./tools/codegraph.ts"
import { goalTools } from "./tools/goal.ts"
import { read } from "./tools/read.ts"
import { sessionTools } from "./tools/sessions.ts"
import { orchestrationLangchainTools } from "./orchestration/langchain-tools.ts"
import { shipGoal } from "./tools/ship.ts"
import { sidekick } from "./tools/sidekick.ts"
import { spawnThread } from "./tools/spawn-thread.ts"
import { workflow } from "./tools/workflow.ts"
import { manageModels } from "./tools/manage-models.ts"
import { manageProvidersTool } from "./tools/manage-providers.ts"
import { request_api_key } from "./tools/request-api-key.ts"
import { manageSkillReposTool } from "./tools/manage-skill-repos.ts"
import { skillTools } from "./tools/skills.ts"
import { write } from "./tools/write.ts"
import { dualTool } from "./tools/result.ts"
import { getTaskOutput, killTask } from "./tools/task.ts"
import { monitor } from "./tools/monitor.ts"
import { recall } from "./tools/recall.ts"
import { updateTodos } from "./tools/todos.ts"
import { resolveFileToolProfile } from "./settings.ts"
import { hashlineRead, hashlineEdit } from "./tools/hashline/index.ts"
import { browserTools, open_app_browser } from "./tools/browser.ts"
import { appBrowserTier, onAppBrowserTierChange } from "./app-browser.ts"
import { hasAppZoo, onAppZooChange } from "./app-zoo.ts"
import { zooTools } from "./tools/zoo.ts"
import { rateDelegate } from "./tools/rate-delegate.ts"
import { stopDelegateTool } from "./tools/stop-delegate.ts"
import { getDelegateStatusTool } from "./tools/get-delegate-status.ts"
import { remember } from "./tools/remember.ts"
import { papercut } from "./tools/papercut.ts"
import { review } from "./tools/review.ts"
import { CODEX_API_ENDPOINT, codexRequestHeaders } from "./providers/codex.ts"

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch", "hashline_edit", "hashline_write"])
export function editedFilesForSession(sessionId: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const starts = new Map<string, unknown>()
  const history = Store.historyWithSeq(sessionId)
  for (const { event } of history) {
    if (event.type === "tool.start" && EDIT_TOOLS.has(event.name)) starts.set(event.id, event.input)
    if (event.type !== "tool.end" || !event.ok || !starts.has(event.id)) continue
    const paths: string[] = []
    const walk = (value: unknown, key = "") => {
      if (typeof value === "string" && /^(path|file|file_path|filename)$/i.test(key)) paths.push(value)
      else if (Array.isArray(value)) value.forEach((v) => walk(v, key))
      else if (value && typeof value === "object") Object.entries(value).forEach(([k, v]) => walk(v, k))
    }
    walk(starts.get(event.id))
    for (const path of paths) if (!seen.has(path)) { seen.add(path); found.push(path) }
  }
  return found.slice(-30)
}

/** Codex-mode `[id: …]` markers: appended to every tool result the MODEL sees so
 * it can cite tool items in notes and read them back with history_read_item. This
 * is a wrapModelCall request transform — agent state, the streamed ToolMessage
 * (which run.ts persists as tool.end) and the compaction summarizer never see it. */
export const toolResultIdMarker = (toolCallId: string) => `\n[id: ${toolCallId}]`
export function markToolResultsForModel(messages: any[]): any[] {
  return messages.map((message) => {
    if (message?._getType?.() !== "tool" || typeof message.tool_call_id !== "string" || !message.tool_call_id) return message
    const marker = toolResultIdMarker(message.tool_call_id)
    const content = typeof message.content === "string" ? message.content + marker : Array.isArray(message.content) ? [...message.content, { type: "text", text: marker }] : undefined
    if (content === undefined) return message
    return new ToolMessage({ content, tool_call_id: message.tool_call_id, name: message.name, id: message.id, status: message.status, artifact: message.artifact, additional_kwargs: message.additional_kwargs, response_metadata: message.response_metadata })
  })
}
export function codexToolResultMarkerMiddleware() {
  return createMiddleware({
    name: "CodexToolResultMarkers",
    wrapModelCall: async (request, handler) => handler({ ...request, messages: markToolResultsForModel(request.messages) }),
  })
}

/** The context-budget tools for a provider: Codex-trained models get the Codex
 * history-notes surface (flat names); everyone else keeps the generic tools. */
export function contextToolsFor(providerId: string) {
  return isCodexContextProvider(providerId) ? codexContextTools : [notes, get_context_remaining, compact_context]
}

export const CONTEXT_WINDOW_MARKER = "lc_context_window"
const hasContextWindowBlock = (message: any) => message?.additional_kwargs?.[CONTEXT_WINDOW_MARKER] === true
/** The reminder records which summary it answered: agents are cached per selection
 * and shared across threads, so "last handled id" alone would re-handle (and
 * re-emit context.compacted for) a thread whose summary another thread's compaction
 * displaced. In codex mode that would also skew the window ids. */
const HANDLED_SUMMARY_KEY = "lc_for_summary"

export function makePostCompactionReminder(options: { notesOnly?: boolean; codexContext?: boolean } = {}) {
  let handledSummaryId: string | undefined
  const codex = options.codexContext === true
  return async function postCompactionReminder(
    state: { messages: any[] },
    runtime: { configurable?: { thread_id?: unknown; emitSessionEvent?: unknown } },
    collect: (sessionId: string, threadId: string) => Parameters<typeof formatSystemReminder>[0] = (sessionId, threadId) => {
      const goal = options.notesOnly ? null : Store.getGoal(sessionId)
      const noteRows = Store.listNotes(sessionId, threadId)
      return {
        goal: goal ? { objective: goal.objective, status: goal.status, mode: goal.mode ?? "direct", turns: goal.turns, maxTurns: goal.maxTurns } : undefined,
        sidekicks: options.notesOnly ? undefined : activeSidekickSummaries(sessionId),
        children: options.notesOnly ? undefined : runningChildSummaries(sessionId),
        detachedSpawns: options.notesOnly ? undefined : runningDetachedSpawnSummaries(sessionId),
        tasks: options.notesOnly ? undefined : snapshotSessionTasks(sessionId).map((task) => ({ taskId: task.taskId, status: task.status, command: task.command.split(/\r?\n/, 1)[0] })),
        todos: options.notesOnly ? undefined : Store.getTodos(sessionId).map((todo) => ({ id: todo.id, content: todo.content, status: todo.status, assignee: todo.assignee })),
        editedFiles: options.notesOnly ? undefined : editedFilesForSession(sessionId).map((path) => ({ path })),
        // Codex mode never inlines note text: the model reads notes via notes_read_file.
        notes: noteRows.map((note) => ({ path: note.path, lines: note.lines, bytes: note.bytes, ...(codex ? {} : { text: Store.getNote(sessionId, note.threadId, note.path) ?? "" }) })),
      }
    },
  ) {
    const threadId = runtime.configurable?.thread_id
    if (typeof threadId !== "string") return
    const summary = state.messages.findLast((message) => message?.additional_kwargs?.lc_source === "summarization")
    const summaryId = summary?.id
    const handled = !!summaryId && (summaryId === handledSummaryId || state.messages.some((message) => message?.additional_kwargs?.[HANDLED_SUMMARY_KEY] === summaryId))
    if (!summaryId || handled) {
      // Fresh codex thread: emit Codex's <context_window> block once, before the
      // first model call, so the model knows its window id from the start.
      if (!codex || summaryId || state.messages.some(hasContextWindowBlock)) return
      const sessionId = sessionForThread(threadId) ?? threadId
      const block = formatContextWindowBlock({ agentName: agentNameFor(sessionId, threadId), current: Store.countCompactions(sessionId) + 1, notes: Store.listNotes(sessionId, threadId) })
      return { messages: [new SystemMessage({ content: block, additional_kwargs: { lc_source: "chunky-system-reminder", [CONTEXT_WINDOW_MARKER]: true } })] }
    }
    const sessionId = sessionForThread(threadId) ?? threadId
    handledSummaryId = summaryId
    const emitSessionEvent = runtime.configurable?.emitSessionEvent
    // run.ts supplies emitSessionEvent: emit; the server emitter persists context.compacted
    // through Store.appendEvent (only progress/rewind/background/failure are live-only).
    if (typeof emitSessionEvent === "function") emitSessionEvent({ type: "context.compacted", sessionId })
    const removals = state.messages
      .filter((message) => message?.additional_kwargs?.lc_source === "chunky-system-reminder" && message.id)
      .map((message) => new RemoveMessage({ id: message.id }))
    const live = collect(sessionId, threadId)
    const reminder = formatSystemReminder(codex ? { ...live, notes: undefined } : live)
    const recallLine = codex
      ? "Older context was summarized into the message above. Read your checkpoint with notes_read_file and recover any missing details with the history_* tools."
      : "Older context was summarized; the full unabridged transcript remains available via recall (list_windows shows each context window; window=-2 reads the previous one; cite seq_start/seq_end). Persistent working context is available via notes (read/list/search)."
    let content = reminder
      ? reminder.replace("\n</system-reminder>", `\n${recallLine}\n</system-reminder>`)
      : `<system-reminder>\n${recallLine}\n</system-reminder>`
    if (codex) {
      // The compaction just persisted one more context.compacted marker (Codex-mode
      // windows are numbered from those markers, matching history_list_windows).
      const compacted = Math.max(1, Store.countCompactions(sessionId))
      content += `\n${formatContextWindowBlock({ agentName: agentNameFor(sessionId, threadId), current: compacted + 1, previous: compacted, notes: live.notes ?? [] })}`
    }
    return { messages: [...removals, new SystemMessage({ content, additional_kwargs: { lc_source: "chunky-system-reminder", [HANDLED_SUMMARY_KEY]: summaryId, ...(codex ? { [CONTEXT_WINDOW_MARKER]: true } : {}) } })] }
  }
}
const agentNameFor = (sessionId: string, threadId: string) => threadId === sessionId ? "lead" : threadId
export const postCompactionReminder = makePostCompactionReminder()

function responseItemsForCompaction(messages: any[]): any[] {
  messages = stripInlineImages(messages, 0)
  return messages.flatMap((message) => {
    const role = message?._getType?.() === "human" ? "user" : message?._getType?.() === "ai" ? "assistant" : message?._getType?.() === "tool" ? "user" : undefined
    if (!role) return []
    const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content)
    return [{ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text: content }] }]
  })
}

export function remoteCompactionMiddleware(provider: string, model: string, options: { fetch?: typeof fetch; sessionId?: string; requestHeaders?: () => Promise<Headers> } = {}) {
  let snapshot: any[] | undefined
  let handled: unknown
  let pending: Promise<void> | undefined
  return {
    name: "remoteCodexCompaction",
    beforeModel: async (state: { messages: any[] }) => { snapshot = state.messages.slice() },
    afterModel: async (state: { messages: any[] }, runtime: { configurable?: { thread_id?: unknown } }) => {
      if (provider !== "codex" || !snapshot) return
      const summary = state.messages.findLast((m) => m?.additional_kwargs?.lc_source === "summarization")
      if (!summary || summary.id === handled) return
      handled = summary.id
      const sessionId = options.sessionId ?? sessionForThread(typeof runtime.configurable?.thread_id === "string" ? runtime.configurable.thread_id : undefined)
      if (!sessionId) return
      pending = (async () => {
        try {
          const headers = await (options.requestHeaders ?? codexRequestHeaders)()
          headers.set("accept", "text/event-stream"); headers.set("content-type", "application/json")
          const input = responseItemsForCompaction(snapshot!)
          input.push({ type: "compaction_trigger" })
          const response = await (options.fetch ?? fetch)(CODEX_API_ENDPOINT, { method: "POST", headers, body: JSON.stringify({ model, input, stream: true, store: false, include: ["reasoning.encrypted_content"] }) })
          if (!response.ok || !response.body) return
          let text = ""
          for await (const chunk of response.body) text += new TextDecoder().decode(chunk)
          const items: any[] = []
          for (const line of text.split(/\r?\n/).filter((line) => line.startsWith("data:"))) {
            try { const event = JSON.parse(line.slice(5)); if (event.type === "response.output_item.done" && event.item) items.push(event.item) } catch {}
          }
          const compaction = items.find((item) => item.type === "compaction" || item.type === "compaction_summary")
          if (!compaction?.encrypted_content) return
          Store.setCompactionArtifact(sessionId, { provider: "codex", model, replacementHistory: [compaction], boundary: typeof summary.content === "string" ? summary.content : String(summary.content) })
        } catch (error) { console.warn(`[codex] remote compaction unavailable: ${(error as Error).message}`) }
      })()
    },
    drain: async () => { await pending },
  }
}

// Re-export pure gating/classification helpers for tests and callers.
export {
  CORE_TOOL_NAMES,
  buildToolSearchMiddleware,
  deferredToolNames,
  isCoreToolName,
  isGptVersionAtLeast,
  parseGptVersion,
  partitionTools,
  portableToolSetFor,
  supportsNativeToolSearch,
  toolSearchMiddlewareConfigFor,
} from "./tool-search.ts"

/**
 * advisor — consult a stronger model on demand. Unlike spawn_thread (a fresh,
 * run-to-completion worker), the advisor is a PERSISTENT side thread on a stable
 * thread_id: it remembers earlier consults this session and gathers its own
 * context via read-only tools. Mirrors spawn_thread's shape — it finds the active
 * run's ThreadManager via configurable.thread_id and delegates to consultAdvisor.
 */
const advisor = tool(
  async ({ question, pointers }: { question: string; pointers?: string }, config?: unknown) => {
    const callerThreadId = (config as any)?.configurable?.thread_id as string | undefined
    const ctx = threadContextFor(callerThreadId)
    if (!ctx || !callerThreadId) {
      return "error: advisor is only available inside an active session run."
    }
    return ctx.consultAdvisor({ callerThreadId, question, pointers })
  },
  {
    name: "advisor",
    description:
      "Consult your advisor — a stronger model running as a persistent side thread that remembers your earlier " +
      "consultations this session and can read files and search the codebase itself. Use it for a hard decision, a " +
      "subtle bug, an architecture/design question, a plan, or when you're stuck. Give it a focused brief: state the " +
      "question and point it at the specific files/lines it needs (e.g. 'review the retry logic in src/net.ts around " +
      "line 80 — it deadlocks under load'). Don't paste whole files — point, don't dump. Ask early rather than " +
      "thrashing. Returns the advisor's guidance.",
    schema: z.object({
      question: z.string().describe("The question or problem to get advice on."),
      pointers: z
        .string()
        .optional()
        .describe(
          "Where to look: files/lines/context the advisor should read (it has read access), plus any brief " +
            "recent-context summary. Point, don't paste whole files.",
        ),
    }),
  },
)

/**
 * Durable checkpointer so agent memory survives a restart, backed by bun:sqlite
 * (the official saver uses better-sqlite3, which Bun can't load). Uses a SEPARATE
 * sqlite file from the session store to avoid cross-connection write contention.
 * Falls back to in-memory only if the bun:sqlite saver can't initialize.
 */
function makeCheckpointer() {
  try {
    const { BunSqliteSaver, IncognitoCheckpointSaver } = require("./bun-sqlite-saver.ts")
    return new IncognitoCheckpointSaver(BunSqliteSaver.fromConnString(process.env.CHUNKY_GRAPH_DB || "chunky-graph.db"))
  } catch (err) {
    const { MemorySaver } = require("@langchain/langgraph")
    console.warn(`[@chunky/server] durable checkpointer unavailable (${(err as Error).message}); using in-memory`)
    return new MemorySaver()
  }
}

export interface BuildAgentOpts {
  /** Build the normal agent with repository-less working-directory guidance. */
  repoLess?: boolean
  // Retained for compatibility. Real nested threads now come from the spawn_thread
  // tool (see threads.ts), not DeepAgents' subagent roster / task tool, so this is
  // no longer wired into agent construction.
  subagents?: unknown[]
}

/** True for OpenAI's GPT/Codex model family — the models trained on the V4A
 *  `apply_patch` tool. Matches on provider id ("codex" is the ChatGPT/Codex
 *  OAuth provider) OR on the model id itself (a "gpt"/"codex" model served
 *  through another OpenAI-compatible provider, e.g. Zen). */
function isGptCodexFamily(modelId: string | undefined, providerId: string): boolean {
  if (providerId === "codex") return true
  const id = (modelId ?? "").toLowerCase()
  return id.includes("gpt") || id.includes("codex")
}

/**
 * Pick the edit tool(s) for the active model. GPT/Codex models are trained on
 * the V4A `apply_patch` format, so they get that tool (name "apply_patch");
 * every other model gets the Pi-ported `edit` tool (name "edit"). Exactly one
 * edit tool is bound per model — this is the per-model swap.
 */
export function editToolsForModel(modelId: string | undefined, providerId: string) {
  return isGptCodexFamily(modelId, providerId) ? [applyPatch] : [dualTool(editTool)]
}

function fileToolsFor(modelId: string | undefined, providerId: string) {
  if (resolveFileToolProfile() !== "hashline") return [read, ...editToolsForModel(modelId, providerId)]
  return isGptCodexFamily(modelId, providerId) ? [hashlineRead, applyPatch] : [hashlineRead, dualTool(hashlineEdit)]
}

export function sidekickFileToolsFor(modelId: string | undefined, providerId: string) {
  if (resolveFileToolProfile() === "hashline") return isGptCodexFamily(modelId, providerId) ? [hashlineRead, applyPatch] as const : [hashlineRead, dualTool(hashlineEdit)] as const
  return [read, editToolsForModel(modelId, providerId)[0]] as const
}

/** The name of the edit tool bound for the active model — used to adapt the
 *  system prompt's edit guidance to whichever tool the model actually has. */
export function editToolNameForModel(modelId: string | undefined, providerId: string): EditToolName {
  return isGptCodexFamily(modelId, providerId) ? "apply_patch" : "edit"
}

/**
 * The executor's toolset for a selection: the always-on read/bash/write +
 * the per-model edit tool + the `sidekick` (the default delegation path, unless
 * disabled), PLUS the `advisor` tool when an advisor is configured AND differs
 * from the executor (always-on + auto-suppress; see advisorFor).
 * Factored out so a test can assert seat presence without building a model.
 */
export function executorToolsFor(selection: AgentSelection, sessionId?: string) {
  const advisorSel = advisorFor(selection, sessionId)
  const sidekickSel = sidekickFor(selection, sessionId)
  const reviewSel = resolveReviewSelection(sessionId)
  const browserTier = appBrowserTier()
  const tools = [
    ...fileToolsFor(selection.model, selection.provider),
    dualTool(bash),
    monitor,
    recall,
    ...contextToolsFor(selection.provider),
    getTaskOutput,
    killTask,
    fffind,
    ffgrep,
    goto_definition,
    find_references,
    write,
    remember,
    papercut,
    ...(sidekickSel ? [sidekick] : []),
    spawnThread,
    rateDelegate,
    stopDelegateTool,
    getDelegateStatusTool,
    ...goalTools,
    // DeepAgents' write_todos was deliberately removed; this is its intentional lead-only replacement.
    updateTodos,
    shipGoal,
    ...sessionTools,
    ...orchestrationLangchainTools(),
    workflow,
    manageModels,
    manageProvidersTool,
    manageSkillReposTool,
    ...skillTools,
    ...(browserTier ? [request_api_key] : []),
    ...(browserTier === "cdp" ? [...browserTools, open_app_browser] : browserTier === "open" ? [open_app_browser] : []),
    ...(hasAppZoo() ? zooTools : []),
    ...(advisorSel ? [advisor] : []),
    ...(reviewSel ? [review] : []),
  ]
  return { tools, hasAdvisor: advisorSel != null, hasSidekick: sidekickSel != null, hasReview: reviewSel != null }
}

/** Max LangGraph steps per turn (a step ≈ one model call or tool node). LangGraph
 *  defaults to 25, which is nowhere near enough for real coding — a build/edit turn
 *  is easily dozens-to-hundreds of tool calls. Set high so it's not a wall; it's a
 *  runaway-loop backstop, not a work budget. Applied to every `.stream()` call
 *  (run.ts, threads.ts). Override with CHUNKY_RECURSION_LIMIT. */
export const RECURSION_LIMIT = Number(process.env.CHUNKY_RECURSION_LIMIT) || 750

/**
 * Agent construction plan for a selection: tools, prompt flags, and optional
 * native tool-search middleware config. Pure enough for unit tests — does not
 * call resolveModel / createAgent.
 */
export function agentPlanFor(selection: AgentSelection, sessionId?: string) {
  const { tools, hasAdvisor, hasSidekick, hasReview } = executorToolsFor(selection, sessionId)
  const sidekickSeats = listSidekickSeats(sessionId)
  const nativeToolSearch = supportsNativeToolSearch(selection.provider, selection.model)
  const toolSearchConfig = toolSearchMiddlewareConfigFor(
    selection.provider,
    selection.model,
    tools,
  )
  return {
    tools,
    hasAdvisor,
    hasSidekick,
    hasReview,
    sidekickSeats,
    sidekickConfig: effectiveSidekickConfig(sessionId),
    sidekickSeatConfigs: effectiveSidekickSeats(sessionId),
    nativeToolSearch,
    /** Non-null only when gate is open and there is at least one deferred tool. */
    toolSearchConfig,
    editToolName: editToolNameForModel(selection.model, selection.provider),
  }
}

/** Build the lean agent for one explicit provider/model selection + workspace.
 * Tools resolve the run's workspace from `configurable.workspace` at execute
 * time; the workspace here only feeds the system prompt (working directory).
 * The system prompt is ~300 tokens. */
export function buildAgent(
  selection: AgentSelection = activeSelection(),
  workspace: string = LAUNCH_WORKSPACE,
  _opts: BuildAgentOpts = {},
  agentsMd?: string | null,
  sessionId?: string,
  repoMemory?: string | null,
) {
  const providerId = selection.provider
  const modelId = selection.model ?? (providerId === "codex" ? CODEX_DEFAULT_MODEL : "unknown")
  const model = resolveModel(selection, sessionId)
  const repoLess = _opts.repoLess === true
  const plan = agentPlanFor(selection, sessionId)
  // TODO: prompt-caching middleware. langchain exports anthropicPromptCachingMiddleware,
  // but every current provider builds an OpenAI-compatible ChatOpenAI (zen/grok/codex),
  // not ChatAnthropic, so it would be a no-op here. Wire it in if/when an Anthropic
  // provider lands.
  //
  // Native tool search (Codex + GPT ≥ 5.4): providerToolSearchMiddleware defers
  // non-core tools behind OpenAI Responses tool_search. Unsupported provider/model
  // keeps the full always-bound catalog (safe fallback; no middleware, no defer).
  const toolSearchMw = buildToolSearchMiddleware(providerId, modelId, plan.tools)
  const boundTools = portableToolSetFor(providerId, plan.tools)
  return createAgent({
    model,
    tools: boundTools,
    systemPrompt: (repoLess ? buildRepoLessSystemPrompt : buildSystemPrompt)(plan.editToolName, plan.hasAdvisor, workspace, {
      fileToolProfile: resolveFileToolProfile(),
      nativeToolSearch: plan.nativeToolSearch,
      codexContext: isCodexContextProvider(providerId),
      portableToolSearch: providerId === "grok",
      hasSidekick: plan.hasSidekick,
      hasReview: plan.hasReview,
      appBrowser: appBrowserTier(),
      appZoo: hasAppZoo(),
      sidekickSeats: plan.sidekickSeats,
      sidekickConfig: plan.sidekickConfig,
      sidekickSeatConfigs: plan.sidekickSeatConfigs,
      agentsMd,
      repoMemory,
    }),
    checkpointer: makeCheckpointer(),
    // Chunky-owned compaction: a strict 175k token estimate, deliberately not a
    // nominal context-window fraction because models degrade and cost more well
    // below their advertised windows. The latest 15 messages remain verbatim,
    // with tool-call/result pairs kept together; failed summaries leave state intact.
    middleware: [
      remoteCompactionMiddleware(providerId, modelId),
      chunkyCompactionMiddleware({ model, provider: providerId }),
      // The compaction middleware returns RemoveAll + summary + preserved messages.
      // This following hook observes that update and inserts the freshly collected
      // reminder at the only stable point, immediately after the generated summary.
      {
        name: "postCompactionReminder",
        beforeModel: makePostCompactionReminder({ codexContext: isCodexContextProvider(providerId) }),
      },
      ...(isCodexContextProvider(providerId) ? [codexToolResultMarkerMiddleware()] : []),
      ...(toolSearchMw ? [toolSearchMw] : []),
    ],
  })
}

// Cache one agent per full SELECTION signature (provider + model + effort +
// speed) AND workspace — the workspace is baked into the system prompt, so each
// repo gets its own agent instance (OpenCode's per-directory instance pattern)
// and sessions in different repos run concurrently without sharing a cwd. The
// durable sqlite checkpointer is keyed by thread_id, so even a rebuilt agent
// resumes prior memory from disk.
// Agents are intentionally lazy: deterministic thread tests can inject a fake
// stream without requiring any provider credentials at module-import time.
const agentCache = new Map<string, ReturnType<typeof buildAgent>>()

/** The agent for one selection + workspace, rebuilt on first use per key. */
export function getAgent(
  selection: AgentSelection = activeSelection(),
  workspace: string = LAUNCH_WORKSPACE,
  agentsMd?: string | null,
  sessionId?: string,
  repoMemory?: string | null,
): ReturnType<typeof buildAgent> {
  const sig = `${selectionSignature(selection)}@@${workspace}@@${agentsMd ?? ""}@@${repoMemory ?? ""}@@${resolveFileToolProfile()}@@${sessionId ?? ""}`
  let a = agentCache.get(sig)
  if (!a) {
    a = buildAgent(selection, workspace, { repoLess: sessionId ? Store.repositoryScopeOf(sessionId) === "none" : false }, agentsMd, sessionId, repoMemory)
    agentCache.set(sig, a)
  }
  return a
}

/** Drop cached agents so the next getAgent() rebuilds for the current selection.
 *  The /api/model/select and /api/advisor routes call this after a config change —
 *  the latter so executors rebuild to add/drop the always-on advisor tool. */
export function invalidateAgent(): void {
  agentCache.clear()
}

// Browser announcements change both the prompt and bound tool schemas. Subscribe
// once at module load so the next cached-agent lookup always reflects that tier.
onAppBrowserTierChange(() => invalidateAgent())
onAppZooChange(() => invalidateAgent())

/**
 * Build the READ-ONLY advisor agent for one selection. It gets ONLY read + bash
 * (it advises, it must not mutate code — no edit/write/apply_patch/spawn_thread/
 * advisor) and its own system prompt. ThreadManager.consultAdvisor drives it as a
 * persistent side thread on a stable thread_id, so the checkpointer gives it
 * continuity across consults.
 */
export function buildAdvisorAgent(selection: AgentSelection, sessionId?: string) {
  const model = resolveModel(selection, sessionId)
  return createAgent({
    model,
    tools: [resolveFileToolProfile() === "hashline" ? hashlineRead : read, bash, fffind, ffgrep, goto_definition, find_references, ...contextToolsFor(selection.provider)],
    systemPrompt: ADVISOR_SYSTEM_PROMPT,
    checkpointer: makeCheckpointer(),
    middleware: [
      chunkyCompactionMiddleware({ model, provider: selection.provider }),
      { name: "postCompactionNotes", beforeModel: makePostCompactionReminder({ notesOnly: true, codexContext: isCodexContextProvider(selection.provider) }) },
      ...(isCodexContextProvider(selection.provider) ? [codexToolResultMarkerMiddleware()] : []),
    ],
  })
}

/** Detached reviewer agent: the exact read-only set, separate prompt and no
 * thread-context tools, so recursive review/delegation is impossible. */
export function buildReviewAgent(selection: AgentSelection, sessionId?: string) {
  const model = resolveModel(selection, sessionId)
  return createAgent({ model, tools: [resolveFileToolProfile() === "hashline" ? hashlineRead : read, bash, fffind, ffgrep, goto_definition, find_references], systemPrompt: REVIEW_SYSTEM_PROMPT, checkpointer: makeCheckpointer() })
}
export function getReviewAgent(selection: AgentSelection = activeSelection(), sessionId?: string): ReturnType<typeof buildAgent> {
  const sig = "review::" + selectionSignature(selection) + "@@" + resolveFileToolProfile() + "@@" + (sessionId ?? "")
  let a = agentCache.get(sig)
  if (!a) { a = buildReviewAgent(selection, sessionId) as unknown as ReturnType<typeof buildAgent>; agentCache.set(sig, a) }
  return a
}

/** The advisor agent for one selection, cached in the SAME agentCache (keyed
 *  "advisor::<sig>") so invalidateAgent() clears it too. Its prompt embeds no
 *  working directory (tools resolve the run's workspace per-call), so one
 *  instance per selection serves every repo. ThreadManager's default
 *  advisorAgentFor injectable. */
export function getAdvisorAgent(selection: AgentSelection = activeSelection(), sessionId?: string): ReturnType<typeof buildAgent> {
  const sig = "advisor::" + selectionSignature(selection) + "@@" + resolveFileToolProfile() + "@@" + (sessionId ?? "")
  let a = agentCache.get(sig)
  if (!a) {
    a = buildAdvisorAgent(selection, sessionId) as unknown as ReturnType<typeof buildAgent>
    agentCache.set(sig, a)
  }
  return a
}

/**
 * Build the WORKER sidekick agent for one selection. It gets the full hands-on
 * toolset — read/bash/fffind/ffgrep/write + the per-model edit tool — but NO
 * delegation tools (no spawn_thread/workflow/advisor/sidekick: it executes
 * briefs, it doesn't manage). ThreadManager.delegateToSidekick drives it as a
 * persistent side thread on a stable thread_id, so the checkpointer gives it
 * continuity across handoffs — that's what makes follow-up briefs cheap.
 */
export function sidekickToolsFor(selection: AgentSelection) {
  const [fileRead, fileEdit] = sidekickFileToolsFor(selection.model, selection.provider)
  return [fileRead, fileEdit, bash, ...contextToolsFor(selection.provider), recall, fffind, ffgrep, goto_definition, find_references, write]
}

export function buildSidekickAgent(selection: AgentSelection, agentsMd?: string | null, sessionId?: string, repoMemory?: string | null) {
  const model = resolveModel(selection, sessionId)
  return createAgent({
    model,
    tools: sidekickToolsFor(selection),
    systemPrompt: sidekickSystemPrompt(agentsMd, resolveFileToolProfile(), repoMemory, { codexContext: isCodexContextProvider(selection.provider) }),
    checkpointer: makeCheckpointer(),
    middleware: [
      chunkyCompactionMiddleware({ model, provider: selection.provider }),
      { name: "postCompactionNotes", beforeModel: makePostCompactionReminder({ notesOnly: true, codexContext: isCodexContextProvider(selection.provider) }) },
      ...(isCodexContextProvider(selection.provider) ? [codexToolResultMarkerMiddleware()] : []),
    ],
  })
}

/** The sidekick agent for one selection, cached in the SAME agentCache (keyed
 *  "sidekick::<sig>") so invalidateAgent() clears it too. ThreadManager's default
 *  sidekickAgentFor injectable. */
export function getSidekickAgent(selection: AgentSelection = activeSelection(), _workspace?: string, agentsMd?: string | null, sessionId?: string, repoMemory?: string | null): ReturnType<typeof buildAgent> {
  // Include the session workspace as well as the instruction text: identical
  // repo notes must not make a tool-bearing agent instance cross repository
  // boundaries (tools resolve cwd at runtime, but the prompt/checkpointer do
  // not represent that boundary).
  const sig = "sidekick::" + selectionSignature(selection) + "@@" + (_workspace ?? LAUNCH_WORKSPACE) + "@@" + resolveFileToolProfile() + "@@" + (agentsMd ?? "") + "@@" + (repoMemory ?? "") + "@@" + (sessionId ?? "")
  let a = agentCache.get(sig)
  if (!a) {
    a = buildSidekickAgent(selection, agentsMd, sessionId, repoMemory) as unknown as ReturnType<typeof buildAgent>
    agentCache.set(sig, a)
  }
  return a
}
