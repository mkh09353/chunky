// The agent-facing orchestration tool set. Defined ONCE here as plain
// (zod shape + handler) records, then exposed three ways:
//   - to external harnesses (Claude Code, Codex, Cursor, Antigravity, Pi)
//     through Chunky's streamable-HTTP MCP endpoint (mcp-http.ts);
//   - to Chunky's own LangChain loop and the Anthropic-SDK runtime as tools
//     (langchain-tools.ts).
// Every handler receives the CALLER's session id, so "parent", "self", and
// "my children" always mean the thread that made the call.
import { z } from "zod"
import { basename } from "node:path"
import { Store } from "../store.ts"
import { getProvider, listProviders } from "../providers/registry.ts"
import { sessionIsRunning } from "../session-bus.ts"
import { listRepos } from "../repos.ts"
import { Personas, Tasks } from "./db.ts"
import { readThread, searchThreads } from "./search.ts"
import {
  cancelTask,
  delegateTask,
  resolveRepoPath,
  sendToThread,
  taskStatus,
  waitForTask,
  waitForThreads,
} from "./tasks.ts"
import { createPersona, heartbeat, messagePersona, personaForSession, postPersonaUpdate, updatePersona } from "./personas.ts"
import { harnessInfos } from "../harness/registry.ts"

export interface OrchestrationContext {
  /** The calling session (null for anonymous/system callers). */
  sessionId: string | null
}

export interface OrchestrationTool {
  name: string
  description: string
  shape: Record<string, z.ZodTypeAny>
  readOnly?: boolean
  handler: (ctx: OrchestrationContext, args: any) => Promise<string>
}

function requireSession(ctx: OrchestrationContext): string {
  if (!ctx.sessionId) throw new Error("this tool needs a calling session")
  return ctx.sessionId
}

function resolveSessionRef(ref: string): string {
  const id = ref.trim()
  if (Store.exists(id)) return id
  // Prefix match across live sessions (agents abbreviate ids).
  const matches = Store.list().filter((s) => s.sessionId.startsWith(id))
  if (matches.length === 1) return matches[0]!.sessionId
  const persona = Personas.resolve(id)
  if (persona?.homeSessionId) return persona.homeSessionId
  throw new Error(matches.length > 1 ? `session id "${ref}" is ambiguous` : `unknown session "${ref}"`)
}

function short(id: string): string { return id.slice(0, 8) }

function describeSession(id: string): string {
  const s = Store.summary(id)
  const pinned = Store.pinnedSelectionOf(id)
  const persona = Personas.forSession(id)
  const link = Tasks.forChild(id)
  const parts = [`${id}`, `"${(s?.title ?? "").slice(0, 70)}"`]
  if (s?.workspace) parts.push(`repo ${basename(s.workspace)}`)
  parts.push(pinned?.provider ? `${pinned.provider}${pinned.model ? `/${pinned.model}` : ""}` : "chunky (active model)")
  if (persona) parts.push(`@${persona.handle}`)
  parts.push(sessionIsRunning(id) ? "running" : "idle")
  if (link) parts.push(`task ${short(link.taskId)} ${link.status} (parent ${short(link.parentSessionId)})`)
  return parts.join(" · ")
}

const providerField = z.string().optional().describe(
  "Harness/provider to run on: claude-code, codex, cursor, antigravity, pi, or chunky (Chunky's own loop). " +
    "Any provider id from orchestrator_capabilities also works (use chunky:<id> to force a Chunky-native provider). Omit to inherit the caller's.",
)
const modelField = z.string().optional().describe("Model id for that provider (see orchestrator_capabilities). Omit for the provider's default.")
const effortField = z.string().optional().describe("Reasoning effort when supported: low | medium | high | xhigh | max.")

export const ORCHESTRATION_TOOLS: OrchestrationTool[] = [
  {
    name: "orchestrator_capabilities",
    readOnly: true,
    description:
      "List what you can orchestrate: every harness (Claude Code, Codex, Cursor, Antigravity, Pi, Chunky) with install/sign-in state and a short model list, the registered repos, and the personas. Call it once before your first delegate_task.",
    shape: { search: z.string().optional().describe("Filter models by substring.") },
    async handler(ctx, args: { search?: string }) {
      const harnesses = await harnessInfos()
      const rows: string[] = ["# Harnesses"]
      for (const h of harnesses) {
        rows.push(`- ${h.id} (provider "${h.providerId}"): ${h.installed ? `installed${h.version ? ` ${h.version}` : ""}` : "NOT installed"}, auth ${h.auth}${h.enabled ? "" : ", disabled"}${h.detail ? ` — ${h.detail}` : ""}`)
        if (h.installed && h.enabled) {
          const models = await getProvider(h.providerId)?.listModels().catch(() => []) ?? []
          const filtered = args.search ? models.filter((m) => m.id.toLowerCase().includes(args.search!.toLowerCase())) : models
          if (filtered.length) rows.push(`  models: ${filtered.slice(0, 12).map((m) => m.id).join(", ")}${filtered.length > 12 ? ` (+${filtered.length - 12})` : ""}`)
        }
      }
      rows.push("", "# Chunky-native providers (provider: chunky:<id>)")
      for (const p of listProviders(ctx.sessionId)) {
        if (harnesses.some((h) => h.providerId === p.id)) continue
        rows.push(`- ${p.id}: ${p.label}${p.ready() ? "" : " (not signed in)"}`)
      }
      const { repos } = listRepos()
      if (repos.length) {
        rows.push("", "# Repos (workspace: <id or path>)")
        for (const r of repos.slice(0, 30)) rows.push(`- ${r.id}: ${r.path}`)
      }
      const personas = Personas.list()
      if (personas.length) {
        rows.push("", "# Personas (persona: @handle)")
        for (const p of personas) rows.push(`- @${p.handle} ${p.name}: ${p.driver.provider}${p.driver.model ? `/${p.driver.model}` : ""}${p.enabled ? "" : " (disabled)"}; owns ${p.owns.map((o) => o.label ?? o.ref).join(", ") || "nothing"}`)
      }
      if (ctx.sessionId) rows.push("", `# You`, describeSession(ctx.sessionId))
      return rows.join("\n")
    },
  },
  {
    name: "delegate_task",
    description:
      "Start a sub-agent: a NEW thread on any harness (Claude Code, Codex, Cursor, Antigravity, Pi, or Chunky) that works on `task` and REPORTS BACK to you automatically — " +
      "its final message arrives in this thread as a <chunky_task_result> message when it finishes (you are woken if idle). The child sees only `task`, so make it self-contained: goal, constraints, pointers, and what 'done' means. " +
      "Returns a task_id and child session id. Use mode:'wait' only when you need the answer this turn. Use isolation:'worktree' for parallel edits to the same repo.",
    shape: {
      task: z.string().describe("Self-contained brief for the sub-agent."),
      title: z.string().optional().describe("Short title for the child thread (sidebar)."),
      provider: providerField,
      model: modelField,
      effort: effortField,
      persona: z.string().optional().describe("Run as a persona (@handle); its driver, instructions and memory apply."),
      role: z.enum(["implementation", "research", "review", "design", "test", "general"]).optional(),
      workspace: z.string().optional().describe("Repo id or absolute path to run in. Defaults to your workspace."),
      isolation: z.enum(["shared", "worktree"]).optional().describe("'worktree': give the child its own git worktree branch."),
      mode: z.enum(["async", "wait"]).optional().describe("Default async. 'wait' blocks up to timeout_ms for the result."),
      timeout_ms: z.number().optional().describe("For mode 'wait' (default 120000, max 600000)."),
    },
    async handler(ctx, a) {
      const parent = requireSession(ctx)
      const out = await delegateTask(parent, {
        task: a.task, title: a.title, provider: a.provider, model: a.model, effort: a.effort, persona: a.persona,
        role: a.role, workspace: resolveRepoPath(a.workspace), isolation: a.isolation,
      })
      const head = `Started task ${out.task!.taskId} → session ${out.sessionId} on ${out.selection.provider}${out.selection.model ? `/${out.selection.model}` : ""}${out.workspace ? ` in ${out.workspace}` : ""}.`
      if (a.mode === "wait") {
        const done = await waitForTask(out.task!.taskId, a.timeout_ms ?? 120_000)
        if (done.status === "running") return `${head}\nStill running after the wait; you'll get a <chunky_task_result> when it finishes.`
        return `${head}\nStatus: ${done.status}\n\n${done.result ?? done.error ?? "(no output)"}`
      }
      return `${head}\nIt will report back here with a <chunky_task_result>. Don't poll; continue other work or end your turn.`
    },
  },
  {
    name: "task_status",
    readOnly: true,
    description: "Read one delegated task: status (running/completed/failed/cancelled) and, when finished, its final result. Don't poll a running task — its completion wakes you.",
    shape: { task_id: z.string() },
    async handler(_ctx, a) {
      const t = taskStatus(a.task_id)
      return [
        `task ${t.taskId} · ${t.status}${t.running ? " (child running)" : ""} · ${t.provider}${t.model ? `/${t.model}` : ""}`,
        `title: ${t.title}`,
        `child session: ${t.childSessionId}`,
        t.error ? `error: ${t.error}` : "",
        t.result ? `\nresult:\n${t.result}` : "",
      ].filter(Boolean).join("\n")
    },
  },
  {
    name: "task_cancel",
    description: "Stop a delegated task: interrupts the child thread's run. A finished task keeps its result.",
    shape: { task_id: z.string(), reason: z.string().optional() },
    async handler(_ctx, a) {
      const t = await cancelTask(a.task_id, a.reason)
      return `task ${t.taskId} is ${t.status}.`
    },
  },
  {
    name: "task_list",
    readOnly: true,
    description: "List the tasks you delegated (or another session's with session_id), newest last.",
    shape: { session_id: z.string().optional() },
    async handler(ctx, a) {
      const sid = a.session_id ? resolveSessionRef(a.session_id) : requireSession(ctx)
      const tasks = Tasks.forParent(sid)
      if (!tasks.length) return "No delegated tasks."
      return tasks.map((t) => `- ${t.taskId} [${t.status}] ${t.title} → ${t.childSessionId} (${t.provider}${t.model ? `/${t.model}` : ""})`).join("\n")
    },
  },
  {
    name: "thread_launch",
    description:
      "Start a new top-level thread (NOT linked to you; it won't report back). Use when the user asks for a separate thread they'll follow themselves. For sub-agents that report back, use delegate_task.",
    shape: {
      prompt: z.string(),
      title: z.string().optional(),
      provider: providerField,
      model: modelField,
      effort: effortField,
      persona: z.string().optional(),
      workspace: z.string().optional(),
      isolation: z.enum(["shared", "worktree"]).optional(),
    },
    async handler(ctx, a) {
      const out = await delegateTask(ctx.sessionId, {
        task: a.prompt, title: a.title, provider: a.provider, model: a.model, effort: a.effort, persona: a.persona,
        workspace: resolveRepoPath(a.workspace), isolation: a.isolation, link: false,
      })
      return `Launched thread ${out.sessionId} on ${out.selection.provider}${out.selection.model ? `/${out.selection.model}` : ""}.`
    },
  },
  {
    name: "thread_list",
    readOnly: true,
    description: "List threads: your delegated children (scope 'children', default), every recent thread ('all'), or those in your repo ('workspace').",
    shape: { scope: z.enum(["children", "all", "workspace"]).optional(), limit: z.number().optional() },
    async handler(ctx, a) {
      const limit = Math.min(a.limit ?? 30, 100)
      let ids: string[]
      if ((a.scope ?? "children") === "children") {
        ids = Tasks.forParent(requireSession(ctx)).map((t) => t.childSessionId)
        if (!ids.length) return "You have no delegated child threads. Use scope 'all' to see every thread."
      } else if (a.scope === "workspace") {
        const ws = ctx.sessionId ? Store.workspaceOf(ctx.sessionId) : null
        ids = Store.list(ws ?? undefined).map((s) => s.sessionId)
      } else ids = Store.list().map((s) => s.sessionId)
      return ids.slice(0, limit).map((id) => `- ${describeSession(id)}${id === ctx.sessionId ? " ← you" : ""}`).join("\n")
    },
  },
  {
    name: "thread_search",
    readOnly: true,
    description: "Full-text search across every thread's title, messages and answers (all harnesses). Returns session ids with matching snippets; follow up with thread_read.",
    shape: { query: z.string(), limit: z.number().optional(), workspace: z.string().optional().describe("Restrict to a repo id/path.") },
    async handler(ctx, a) {
      const hits = searchThreads(a.query, { limit: a.limit ?? 10, workspace: resolveRepoPath(a.workspace), excludeSessionId: ctx.sessionId ?? undefined })
      if (!hits.length) return `No threads match "${a.query}".`
      return hits.map((h) => `- ${h.sessionId} "${h.title}"${h.provider ? ` [${h.provider}]` : ""} · ${new Date(h.lastActivity).toISOString().slice(0, 16)}\n  ${h.snippet.replace(/\s+/g, " ")}`).join("\n")
    },
  },
  {
    name: "thread_read",
    readOnly: true,
    description: "Read another thread's transcript (user/assistant messages; tools optional). Pass after_seq from a previous read to get only what's new.",
    shape: {
      session_id: z.string().describe("Session id (prefix ok) or a persona @handle for its home thread."),
      after_seq: z.number().optional(),
      max_chars: z.number().optional(),
      include_tools: z.boolean().optional(),
    },
    async handler(_ctx, a) {
      const id = resolveSessionRef(a.session_id)
      const r = readThread(id, sessionIsRunning(id), { afterSeq: a.after_seq, maxChars: a.max_chars, includeTools: a.include_tools })
      if (!r) return `unknown session "${a.session_id}"`
      return `# ${r.title} (${r.sessionId}) · ${r.running ? "running" : "idle"} · last_seq ${r.lastSeq}${r.truncated ? " · truncated" : ""}\n\n${r.text || "(nothing new)"}`
    },
  },
  {
    name: "thread_send",
    description:
      "Send a message into another thread (it arrives as a user message tagged with your session). Starts a turn if it's idle, else queues. Sending to your finished delegated child re-opens its task so it reports back again.",
    shape: {
      session_id: z.string().describe("Target session id (prefix ok) or persona @handle."),
      message: z.string(),
      wait: z.boolean().optional().describe("Wait (up to timeout_ms) for the turn it triggers and return its answer."),
      timeout_ms: z.number().optional(),
    },
    async handler(ctx, a) {
      const id = resolveSessionRef(a.session_id)
      if (id === ctx.sessionId) throw new Error("cannot send to yourself")
      const out = await sendToThread(ctx.sessionId, id, a.message)
      if (!a.wait) return `Delivered to ${id} (${out.delivered}).${out.task ? ` Task ${short(out.task.taskId)} re-opened; it will report back.` : ""}`
      const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), Math.min(a.timeout_ms ?? 120_000, 600_000)))
      const res = await Promise.race([out.done.then(() => "done" as const), timeout])
      if (res === "timeout") return `Delivered to ${id}; still working after the wait.`
      return `Reply from ${id}:\n\n${Store.lastAssistantText(id) ?? "(no answer)"}`
    },
  },
  {
    name: "thread_wait",
    readOnly: true,
    description: "Block until the listed threads are idle (or timeout), then return each one's latest answer. Prefer task notifications; use this only when you must synchronize now.",
    shape: { session_ids: z.array(z.string()), timeout_ms: z.number().optional() },
    async handler(_ctx, a) {
      const ids = (a.session_ids as string[]).map(resolveSessionRef)
      const states = await waitForThreads(ids, a.timeout_ms ?? 120_000)
      return states.map((s) => `## ${s.sessionId} · ${s.running ? "still running" : "idle"}\n${s.running ? "" : (Store.lastAssistantText(s.sessionId) ?? "(no answer)").slice(0, 4000)}`).join("\n\n")
    },
  },
  {
    name: "thread_interrupt",
    description: "Stop another thread's in-flight turn.",
    shape: { session_id: z.string() },
    async handler(_ctx, a) {
      const id = resolveSessionRef(a.session_id)
      const link = Tasks.forChild(id)
      if (link?.status === "running") { await cancelTask(link.taskId, "interrupted"); return `Interrupted ${id} and cancelled task ${short(link.taskId)}.` }
      const { interruptSession } = await import("../session-bus.ts")
      return interruptSession(id) ? `Interrupted ${id}.` : `${id} was not running.`
    },
  },
  {
    name: "thread_update",
    description: "Rename a thread or assign/clear its persona.",
    shape: { session_id: z.string().optional().describe("Defaults to you."), title: z.string().optional(), persona: z.string().nullable().optional() },
    async handler(ctx, a) {
      const id = a.session_id ? resolveSessionRef(a.session_id) : requireSession(ctx)
      if (a.title) Store.setTitle(id, a.title.slice(0, 120))
      if (a.persona !== undefined) {
        const p = a.persona ? Personas.resolve(a.persona) : null
        if (a.persona && !p) throw new Error(`unknown persona "${a.persona}"`)
        Personas.assign(id, p?.id ?? null)
      }
      return describeSession(id)
    },
  },
  // ---- personas ----
  {
    name: "persona_list",
    readOnly: true,
    description: "List personas: persistent agent owners with a driver, standing instructions, memory and owned areas.",
    shape: {},
    async handler() {
      const ps = Personas.list()
      if (!ps.length) return "No personas yet. Create one with persona_create."
      return ps.map((p) => `- @${p.handle} ${p.emoji ?? ""} ${p.name} · ${p.driver.provider}${p.driver.model ? `/${p.driver.model}` : ""} · owns ${p.owns.map((o) => o.label ?? o.ref).join(", ") || "nothing"} · home ${p.homeSessionId ?? "none"}${p.heartbeatMinutes ? ` · heartbeat ${p.heartbeatMinutes}m` : ""}`).join("\n")
    },
  },
  {
    name: "persona_create",
    description: "Create a persona (a persistent owner agent). Give it a driver (provider/model), standing instructions, and the repos/areas/projects it owns.",
    shape: {
      name: z.string(),
      handle: z.string().optional(),
      emoji: z.string().optional(),
      provider: providerField,
      model: modelField,
      effort: effortField,
      instructions: z.string().optional(),
      owns: z.array(z.object({ kind: z.enum(["repo", "area", "project"]), ref: z.string(), label: z.string().optional() })).optional(),
      heartbeat_minutes: z.number().optional().describe("Wake the persona this often to check on its areas (omit for manual)."),
    },
    async handler(_ctx, a) {
      const p = createPersona({
        name: a.name, handle: a.handle, emoji: a.emoji,
        driver: { provider: a.provider ?? "chunky", ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}) },
        instructions: a.instructions, owns: a.owns, heartbeatMinutes: a.heartbeat_minutes ?? null,
      })
      return `Created @${p.handle} (${p.id}).`
    },
  },
  {
    name: "persona_message",
    description: "Message a persona (@handle) in its home thread, creating it if needed. The persona takes it from there (it may delegate and will post updates).",
    shape: { persona: z.string(), message: z.string() },
    async handler(ctx, a) {
      const from = ctx.sessionId ? `${Store.titleOf(ctx.sessionId) ?? "thread"} (${short(ctx.sessionId)})` : "user"
      const out = messagePersona(a.persona, a.message, from)
      return `Delivered to ${a.persona} home thread ${out.sessionId} (${out.delivered}).`
    },
  },
  {
    name: "persona_post_update",
    description: "As the persona running this thread, post a status update to your feed (progress, blocker, question, done). Concise and meaningful — this is what your owner reads.",
    shape: { kind: z.enum(["update", "blocker", "done", "question"]).optional(), text: z.string() },
    async handler(ctx, a) {
      const sid = requireSession(ctx)
      const p = personaForSession(sid)
      if (!p) throw new Error("this thread is not running as a persona")
      postPersonaUpdate(p.id, sid, a.kind ?? "update", a.text)
      return "Posted."
    },
  },
  {
    name: "persona_memory",
    description: "As the persona running this thread, read or rewrite your durable memory (carried into every thread you run). 'append' adds a line; 'replace' rewrites it.",
    shape: { action: z.enum(["read", "append", "replace"]), text: z.string().optional() },
    async handler(ctx, a) {
      const sid = requireSession(ctx)
      const p = personaForSession(sid)
      if (!p) throw new Error("this thread is not running as a persona")
      if (a.action === "read") return p.memory || "(empty)"
      const memory = a.action === "append" ? `${p.memory.trim()}\n- ${a.text ?? ""}`.trim() : (a.text ?? "")
      updatePersona(p.id, { memory: memory.slice(0, 20_000) })
      return `Memory ${a.action === "append" ? "appended" : "replaced"} (${memory.length} chars).`
    },
  },
  {
    name: "persona_update",
    description: "Edit a persona: instructions, owned areas, driver, heartbeat, enabled.",
    shape: {
      persona: z.string(),
      name: z.string().optional(),
      emoji: z.string().optional(),
      instructions: z.string().optional(),
      provider: providerField,
      model: modelField,
      effort: effortField,
      owns: z.array(z.object({ kind: z.enum(["repo", "area", "project"]), ref: z.string(), label: z.string().optional() })).optional(),
      heartbeat_minutes: z.number().nullable().optional(),
      enabled: z.boolean().optional(),
    },
    async handler(_ctx, a) {
      const current = Personas.resolve(a.persona)
      if (!current) throw new Error(`unknown persona "${a.persona}"`)
      const driver = a.provider || a.model || a.effort
        ? { provider: a.provider ?? current.driver.provider, ...(a.model ?? current.driver.model ? { model: a.model ?? current.driver.model } : {}), ...(a.effort ?? current.driver.effort ? { effort: a.effort ?? current.driver.effort } : {}) }
        : undefined
      const p = updatePersona(current.id, {
        name: a.name, emoji: a.emoji, instructions: a.instructions, owns: a.owns, enabled: a.enabled,
        ...(driver ? { driver } : {}), ...(a.heartbeat_minutes !== undefined ? { heartbeatMinutes: a.heartbeat_minutes } : {}),
      })
      return `Updated @${p.handle}.`
    },
  },
  {
    name: "persona_heartbeat",
    description: "Trigger a persona's check-in now (it reviews its running/finished tasks and decides what to do).",
    shape: { persona: z.string() },
    async handler(_ctx, a) {
      const r = heartbeat(a.persona)
      return r.delivered ? `Heartbeat delivered to ${r.sessionId}.` : `Home thread ${r.sessionId} is busy; skipped.`
    },
  },
]

export const ORCHESTRATION_TOOL_NAMES = new Set(ORCHESTRATION_TOOLS.map((t) => t.name))

export function orchestrationTool(name: string): OrchestrationTool | undefined {
  return ORCHESTRATION_TOOLS.find((t) => t.name === name)
}

/** Guidance appended to harness system/developer prompts. */
export function orchestrationGuide(sessionId: string): string {
  const link = Tasks.forChild(sessionId)
  return [
    `<chunky_orchestration session_id="${sessionId}">`,
    `You are running inside Chunky, which can run threads on several agent harnesses (Claude Code, Codex, Cursor, Antigravity, Pi, and Chunky's own loop). Chunky's MCP tools let you orchestrate them:`,
    `- delegate_task: start a sub-agent thread on any harness/model; it reports back here with a <chunky_task_result> when done (don't poll).`,
    `- thread_search / thread_read / thread_list: find and read other threads. thread_send: message another thread. thread_launch: start an unlinked thread.`,
    `- persona_*: personas are persistent owner agents (@handles) with instructions, memory and owned areas.`,
    `Call orchestrator_capabilities before your first delegation. When the user says "spin up a <harness> thread", use delegate_task with provider set to that harness.`,
    link ? `You are a delegated sub-agent for task ${link.taskId} (parent session ${link.parentSessionId}). Finish with a concise final report; it is delivered to the parent automatically.` : ``,
    `</chunky_orchestration>`,
  ].filter(Boolean).join("\n")
}
