// Cross-session delegation. A task is a child Chunky session — running on any
// harness (Chunky's own loop, Claude Code, Codex, Cursor, Antigravity, Pi) —
// that was started by a parent session. When the child's run settles, its final
// answer is written to the task row and delivered back into the parent session
// as a <chunky_task_result> message: immediately if the parent is idle (it wakes
// up and reacts), or queued behind the parent's current turn.
import { randomUUID } from "node:crypto"
import type { OrchestrationTask } from "@chunky/protocol"
import { HARNESS_PROVIDER_IDS } from "@chunky/protocol"
import { Store } from "../store.ts"
import { activeSelection, getProvider, selectionForProvider, type AgentSelection } from "../providers/registry.ts"
import { effectiveSessionSelection } from "../run.ts"
import {
  busInstalled,
  deliverToSession,
  emitToSession,
  interruptSession,
  prepareSession,
  sessionIsRunning,
} from "../session-bus.ts"
import { sessionLabel } from "../tools/sessions.ts"
import { createForkWorktree } from "../worktree-fork.ts"
import { repoById } from "../repos.ts"
import { Personas, Tasks } from "./db.ts"
import type { Effort } from "../settings.ts"

const RESULT_CAP = 12_000
const MAX_WAIT_MS = 10 * 60_000

/** Friendly names agents and users type, mapped to provider ids. Harness names
 *  win over same-named Chunky-native providers; `chunky:<id>` forces native. */
const PROVIDER_ALIASES: Record<string, string> = {
  claude: HARNESS_PROVIDER_IDS["claude-code"],
  "claude-code": HARNESS_PROVIDER_IDS["claude-code"],
  claudecode: HARNESS_PROVIDER_IDS["claude-code"],
  codex: HARNESS_PROVIDER_IDS.codex,
  "codex-cli": HARNESS_PROVIDER_IDS.codex,
  cursor: HARNESS_PROVIDER_IDS.cursor,
  "cursor-agent": HARNESS_PROVIDER_IDS.cursor,
  antigravity: HARNESS_PROVIDER_IDS.antigravity,
  agy: HARNESS_PROVIDER_IDS.antigravity,
  gemini: HARNESS_PROVIDER_IDS.antigravity,
  pi: HARNESS_PROVIDER_IDS.pi,
}

export interface SelectionRequest {
  provider?: string
  model?: string
  effort?: string
}

/** Resolve a requested provider/model into a concrete selection. `chunky`
 *  (or nothing) means Chunky's own loop on the active (or inherited) model. */
export function resolveSelection(req: SelectionRequest, inherit: AgentSelection): AgentSelection {
  const raw = req.provider?.trim().toLowerCase()
  let provider: string | undefined
  if (!raw || raw === "inherit") provider = undefined
  else if (raw === "chunky") provider = activeSelection().provider
  else if (raw.startsWith("chunky:")) provider = raw.slice("chunky:".length)
  else provider = PROVIDER_ALIASES[raw] ?? raw
  if (provider && !getProvider(provider)) {
    throw new Error(`unknown provider "${req.provider}". Call orchestrator_capabilities for the available harnesses and providers.`)
  }
  const effort = req.effort as Effort | undefined
  if (!provider || provider === inherit.provider) {
    return Object.freeze({ ...inherit, ...(req.model ? { model: req.model } : {}), ...(effort ? { effort } : {}) })
  }
  const base = selectionForProvider(provider)
  return Object.freeze({ ...base, provider, ...(req.model ? { model: req.model } : {}), ...(effort ? { effort } : {}) })
}

export interface DelegateRequest extends SelectionRequest {
  task: string
  title?: string
  role?: string
  persona?: string
  /** Workspace path or registered repo id. Defaults to the parent's workspace. */
  workspace?: string
  isolation?: "shared" | "worktree"
  /** Whether the child is linked as a task that reports back (default true). */
  link?: boolean
}

export interface DelegateResult {
  sessionId: string
  task?: OrchestrationTask
  workspace: string | null
  selection: AgentSelection
}

function childPrompt(parentSessionId: string, task: OrchestrationTask | undefined, text: string): string {
  if (!task) return text
  if (task.role && task.role !== "general") text = `Act as the ${task.role} sub-agent for this task.\n\n${text}`
  const parent = sessionLabel(parentSessionId, Store.titleOf(parentSessionId))
  return [
    `<delegated_task task_id="${task.taskId}" from="${parent}">`,
    text,
    `</delegated_task>`,
    ``,
    `You are running as a delegated sub-agent. Do the task, then finish with a concise final report (what you did, what you found, anything the parent must decide). Your final message is delivered to the parent session automatically — do not message it yourself unless you need an answer mid-task (use thread_send with the parent session id: ${parentSessionId}).`,
  ].join("\n")
}

function resolveWorkspace(req: DelegateRequest, parentSessionId: string | null): string | null {
  if (req.workspace) {
    const repo = repoById(req.workspace)
    if (repo) return repo.path
    return req.workspace
  }
  if (parentSessionId) return Store.workspaceOf(parentSessionId)
  return null
}

function emitTask(task: OrchestrationTask): void {
  if (!busInstalled()) return
  for (const sid of new Set([task.parentSessionId, task.childSessionId])) {
    try { emitToSession(sid, { type: "task.update", sessionId: sid, task }) } catch {}
  }
}

/** Start a child session (optionally linked as a task) and deliver `task` to it. */
export async function delegateTask(parentSessionId: string | null, req: DelegateRequest): Promise<DelegateResult> {
  if (!busInstalled()) throw new Error("server not ready: session bus is not installed")
  if (!req.task?.trim()) throw new Error("task is required")
  const persona = req.persona ? Personas.resolve(req.persona) : null
  if (req.persona && !persona) throw new Error(`unknown persona "${req.persona}"`)
  const inherit = parentSessionId ? effectiveSessionSelection(parentSessionId) : activeSelection()
  const selection = resolveSelection(
    {
      provider: req.provider ?? (persona && persona.driver.provider !== "chunky" ? persona.driver.provider : undefined),
      model: req.model ?? persona?.driver.model,
      effort: req.effort ?? persona?.driver.effort,
    },
    inherit,
  )

  const childId = randomUUID()
  let workspace = resolveWorkspace(req, parentSessionId)
  if (req.isolation === "worktree" && workspace) {
    const wt = createForkWorktree(workspace, childId, () => true)
    if (!wt) throw new Error(`could not create a git worktree from ${workspace} (is it a git repository?)`)
    workspace = wt.path
  }
  const title = (req.title?.trim() || req.task.trim().split("\n")[0]!).slice(0, 80)
  Store.createSession(childId, title, workspace, workspace ? "repository" : "none")
  Store.pinSelection(childId, selection)
  if (persona) Personas.assign(childId, persona.id)

  const link = req.link !== false && parentSessionId != null
  const task = link
    ? Tasks.create({
        taskId: randomUUID(),
        parentSessionId: parentSessionId!,
        childSessionId: childId,
        title,
        ...(req.role ? { role: req.role } : {}),
        provider: selection.provider,
        ...(selection.model ? { model: selection.model } : {}),
        ...(persona ? { personaId: persona.id } : {}),
      })
    : undefined
  if (task) emitTask(task)

  const from = parentSessionId ? sessionLabel(parentSessionId, Store.titleOf(parentSessionId)) : "orchestrator"
  const { done } = deliverToSession(childId, { prompt: childPrompt(parentSessionId ?? "", task, req.task), shown: req.task, from })
  if (task) attachCompletion(task.taskId, done)
  return { sessionId: childId, ...(task ? { task } : {}), workspace, selection }
}

const watchers = new Map<string, Promise<OrchestrationTask | null>>()

function attachCompletion(taskId: string, done: Promise<void>): void {
  const p = done.then(() => completeTask(taskId)).catch(() => completeTask(taskId))
  watchers.set(taskId, p)
  void p.finally(() => { if (watchers.get(taskId) === p) watchers.delete(taskId) })
}

/** Did the child's most recent run end in an error with no answer? */
function lastRunFailed(sessionId: string): string | null {
  const recent = Store.recentHistoryWithSeq(sessionId, 60)
  let error: string | null = null
  for (let i = recent.length - 1; i >= 0; i--) {
    const ev = recent[i]!.event as any
    if (ev.threadId) continue
    if (ev.type === "message.user") break
    if (ev.type === "message.delta" && String(ev.text ?? "").trim()) return null
    if (ev.type === "error" && !error) error = String(ev.message ?? "error")
  }
  return error
}

function completeTask(taskId: string): OrchestrationTask | null {
  const current = Tasks.get(taskId)
  if (!current || current.status !== "running") return current
  const answer = Store.lastAssistantText(current.childSessionId)
  const failure = lastRunFailed(current.childSessionId)
  const result = answer ? (answer.length > RESULT_CAP ? `${answer.slice(0, RESULT_CAP)}\n…(truncated; read the full thread with thread_read)` : answer) : null
  const finished = Tasks.finish(taskId, failure && !answer ? "failed" : "completed", result, failure)
  if (!finished) return null
  emitTask(finished)
  notifyParent(finished)
  return finished
}

function notifyParent(task: OrchestrationTask): void {
  if (!busInstalled() || !Store.exists(task.parentSessionId)) return
  const providerLabel = getProvider(task.provider)?.label ?? task.provider
  const status = task.status === "completed" ? "completed" : task.status
  const prompt = [
    `<chunky_task_result task_id="${task.taskId}" status="${status}" child_session_id="${task.childSessionId}" provider="${task.provider}"${task.model ? ` model="${task.model}"` : ""}>`,
    `<title>${task.title}</title>`,
    task.error ? `<error>${task.error}</error>` : "",
    `<result>`,
    task.result ?? "(the child produced no final message)",
    `</result>`,
    `</chunky_task_result>`,
    ``,
    `A delegated task you started has finished. Review the result; follow up with thread_send (same child session) if it needs more work, or carry on with your plan.`,
  ].filter(Boolean).join("\n")
  const icon = task.status === "completed" ? "✓" : task.status === "cancelled" ? "⏹" : "✗"
  try {
    deliverToSession(task.parentSessionId, {
      prompt,
      shown: `${icon} Task "${task.title}" ${status} · ${providerLabel}`,
      from: `task ${task.taskId.slice(0, 8)}`,
    })
    Tasks.markDelivered(task.taskId)
  } catch {
    // Parent queue full: the result stays readable through task_status.
  }
}

export async function cancelTask(ref: string, reason?: string): Promise<OrchestrationTask> {
  const task = Tasks.resolve(ref)
  if (!task) throw new Error(`unknown task "${ref}"`)
  if (task.status !== "running") return task
  const finished = Tasks.finish(task.taskId, "cancelled", Store.lastAssistantText(task.childSessionId), reason ?? "cancelled")!
  interruptSession(task.childSessionId)
  emitTask(finished)
  return finished
}

export function taskStatus(ref: string): OrchestrationTask & { running: boolean } {
  const task = Tasks.resolve(ref)
  if (!task) throw new Error(`unknown task "${ref}"`)
  if (task.status !== "running") Tasks.markDelivered(task.taskId)
  return { ...task, running: sessionIsRunning(task.childSessionId) }
}

/** Wait (bounded) for a task to settle; returns the latest snapshot. */
export async function waitForTask(ref: string, timeoutMs: number): Promise<OrchestrationTask> {
  const task = Tasks.resolve(ref)
  if (!task) throw new Error(`unknown task "${ref}"`)
  if (task.status !== "running") return task
  const watcher = watchers.get(task.taskId)
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS)))
  if (watcher) await Promise.race([watcher, timeout])
  else await Promise.race([waitIdle(task.childSessionId), timeout])
  return Tasks.get(task.taskId)!
}

async function waitIdle(sessionId: string): Promise<void> {
  while (sessionIsRunning(sessionId)) await new Promise((r) => setTimeout(r, 500))
}

/** Wait until every listed session is idle, or the timeout passes. */
export async function waitForThreads(sessionIds: string[], timeoutMs: number): Promise<Array<{ sessionId: string; running: boolean }>> {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS)
  // Give a just-delivered message a moment to start its run.
  await new Promise((r) => setTimeout(r, 250))
  while (Date.now() < deadline && sessionIds.some((id) => sessionIsRunning(id))) await new Promise((r) => setTimeout(r, 500))
  return sessionIds.map((sessionId) => ({ sessionId, running: sessionIsRunning(sessionId) }))
}

/** Send a message to another session. If it is a finished task child of the
 *  sender, the task is re-opened so its next answer reports back again. */
export async function sendToThread(
  senderSessionId: string | null,
  targetSessionId: string,
  message: string,
): Promise<{ delivered: "now" | "queued"; done: Promise<void>; task?: OrchestrationTask }> {
  if (!(await prepareSession(targetSessionId))) throw new Error(`unknown session "${targetSessionId}"`)
  const from = senderSessionId ? sessionLabel(senderSessionId, Store.titleOf(senderSessionId)) : "user"
  const envelope = senderSessionId
    ? `\n\n<sender_info>${JSON.stringify({ sessionId: senderSessionId, title: Store.titleOf(senderSessionId) ?? undefined })}</sender_info>`
    : ""
  const note = senderSessionId ? `[Chunky: the agent in thread "${senderSessionId}" sent this message, not the user.]\n\n` : ""
  const link = Tasks.forChild(targetSessionId)
  const reopen = link && senderSessionId === link.parentSessionId && link.status !== "running"
  const out = deliverToSession(targetSessionId, { prompt: `${note}${message}${envelope}`, shown: message, from })
  if (link && reopen) {
    Tasks.reopen(link.taskId)
    const reopened = Tasks.get(link.taskId)!
    emitTask(reopened)
    attachCompletion(link.taskId, out.done)
    return { ...out, task: reopened }
  }
  return out
}

/** On boot, tasks left "running" by a previous process can no longer report. */
export function reconcileOrphanedTasks(): void {
  for (const task of Tasks.running()) {
    if (sessionIsRunning(task.childSessionId)) continue
    const answer = Store.lastAssistantText(task.childSessionId)
    Tasks.finish(task.taskId, answer ? "completed" : "failed", answer, answer ? null : "server restarted before the task finished")
  }
}

export function resolveRepoPath(ref: string | undefined): string | undefined {
  if (!ref) return undefined
  return repoById(ref)?.path ?? ref
}
