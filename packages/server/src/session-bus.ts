// Inter-session message bus. All sessions live in THIS server process, so
// "send a message to another session" (the send_to_session tool) needs no
// sockets — just a way to reach index.ts's dispatch/emit machinery without a
// module cycle. index.ts installs its implementations at startup via
// installSessionBus(); the tools import only this module.
//
// Delivery semantics:
// - target idle    -> the message starts a turn immediately
// - target running -> the message is queued and starts a turn when the current
//                     one (including any goal continuations) finishes
// Restart queues the message first, then aborts the in-flight turn.
import type { AgentEvent } from "@chunky/protocol"

export interface SessionBusImpl {
  /** Lazily make an archived session dispatchable. */
  prepareSession?(sessionId: string): Promise<boolean>
  /** Emit (persist + fan out) one already-shaped event to a session's stream. */
  emitUserMessage(sessionId: string, text: string, from: string): void
  /** Emit (persist + fan out) an arbitrary protocol event to a session's stream —
   *  e.g. the goal.update marker a ship_goal stamps onto the session it creates. */
  emitEvent(sessionId: string, ev: AgentEvent): void
  /** Emit only to current subscribers; never persist or replay this event. */
  emitLiveEvent(sessionId: string, ev: AgentEvent): void
  /** Start a run and resolve after it settles. A false result indicates failure. */
  dispatch(sessionId: string, text: string, outputId?: string): Promise<void | boolean>
  /** Whether the session has an in-flight run right now. */
  isRunning(sessionId: string): boolean
  isHeld?(sessionId: string): boolean
  /** Abort the session's in-flight run (if any). */
  interrupt?(sessionId: string): boolean
  signal?(sessionId: string): AbortSignal | undefined
}

interface QueuedMessage {
  /** The prompt handed to the model (includes the sender_info envelope). A
   *  function is resolved when the delivery actually starts, so a queued
   *  message can absorb later additions (coalesced task results). */
  prompt: string | (() => string)
  /** The visible message text (envelope stripped) for the transcript event. */
  shown: string | (() => string)
  /** Short human label of the sending session. */
  from: string
  outputId?: string
  beforeStart?: () => void
  /** Resolves when the delivered message's run completes. */
  resolve: (succeeded: boolean) => void
}

let impl: SessionBusImpl | null = null
const queues = new Map<string, QueuedMessage[]>()

/** Max messages parked behind a busy session — a backstop against a runaway
 *  sender, not a throughput knob. */
export const MAX_QUEUED = 10

export function installSessionBus(i: SessionBusImpl): void {
  impl = i
}

/** Test seam: uninstall + drop all queues. */
export function resetSessionBus(): void {
  impl = null
  queues.clear()
}

export function busInstalled(): boolean {
  return impl != null
}

export function queuedCount(sessionId: string): number {
  return queues.get(sessionId)?.length ?? 0
}

/** Whether the session has an in-flight run (false when the bus isn't up). */
export function sessionIsRunning(sessionId: string): boolean {
  return impl?.isRunning(sessionId) ?? false
}

export function sessionTurnSignal(sessionId: string): AbortSignal | undefined {
  return impl?.signal?.(sessionId)
}

/** Abort a session's in-flight run and drop anything queued behind it. */
export function interruptSession(sessionId: string): boolean {
  queues.get(sessionId)?.forEach((m) => m.resolve(false))
  queues.delete(sessionId)
  return impl?.interrupt?.(sessionId) ?? false
}

export async function prepareSession(sessionId: string): Promise<boolean> {
  if (!impl) throw new Error("session bus not installed (server not fully started)")
  return impl.prepareSession ? impl.prepareSession(sessionId) : true
}

/** Emit an arbitrary protocol event onto a session's stream (persist + fan out).
 *  Throws when the bus isn't installed — callers gate on busInstalled(). */
export function emitToSession(sessionId: string, ev: AgentEvent): void {
  if (!impl) throw new Error("session bus not installed (server not fully started)")
  impl.emitEvent(sessionId, ev)
}

/** Emit an event only to current SSE subscribers. It is never stored or replayed. */
export function emitLiveToSession(sessionId: string, ev: AgentEvent): void {
  if (!impl) throw new Error("session bus not installed (server not fully started)")
  impl.emitLiveEvent(sessionId, ev)
}

function startDelivery(sessionId: string, msg: QueuedMessage): void {
  const bus = impl!
  void (async () => {
    try {
      msg.beforeStart?.()
      const prompt = typeof msg.prompt === "function" ? msg.prompt() : msg.prompt
      const shown = typeof msg.shown === "function" ? msg.shown() : msg.shown
      bus.emitUserMessage(sessionId, shown, msg.from)
      msg.resolve((await bus.dispatch(sessionId, prompt, msg.outputId)) !== false)
    } catch {
      msg.resolve(false)
    } finally {
      drainQueue(sessionId)
    }
  })()
}

/**
 * Deliver a message to `sessionId`: immediately when idle, queued behind the
 * current run otherwise. Returns how it was delivered plus a promise that
 * resolves when the message's own run has completed (for wait_for_reply).
 * The succeeded promise also distinguishes failed or dropped deliveries.
 */
export function deliverToSession(
  sessionId: string,
  message: Pick<QueuedMessage, "prompt" | "shown" | "from" | "beforeStart" | "outputId">,
  /** `true` (legacy) = restart: interrupt the current run and go first.
   *  priority = jump ahead of other queued messages (usage-hold recovery). */
  options: boolean | { restart?: boolean; priority?: boolean } = false,
): { delivered: "now" | "queued"; done: Promise<void>; succeeded: Promise<boolean> } {
  const restart = typeof options === "boolean" ? options : options.restart === true
  const priority = typeof options === "object" && options.priority === true
  if (!impl) throw new Error("session bus not installed (server not fully started)")

  let resolve!: (succeeded: boolean) => void
  const succeeded = new Promise<boolean>((r) => {
    resolve = r
  })
  const done = succeeded.then(() => undefined)
  const queued: QueuedMessage = { ...message, resolve }

  if (impl.isRunning(sessionId) || impl.isHeld?.(sessionId) || (!priority && queuedCount(sessionId) > 0)) {
    const q = queues.get(sessionId) ?? []
    if (q.length >= MAX_QUEUED) throw new Error(`session ${sessionId} already has ${MAX_QUEUED} queued messages`)
    if (restart) q.unshift(queued)
    else q.push(queued)
    queues.set(sessionId, q)
    if (restart) impl.interrupt?.(sessionId)
    if (!impl.isRunning(sessionId)) drainQueue(sessionId)
    return { delivered: "queued", done, succeeded }
  }

  startDelivery(sessionId, queued)
  return { delivered: "now", done, succeeded }
}

/** Called by index.ts whenever a session's run finishes: if messages are parked
 *  behind it, start the next one. (Also self-called between queued messages.) */
export function drainQueue(sessionId: string): void {
  if (!impl || impl.isRunning(sessionId) || impl.isHeld?.(sessionId)) return
  const q = queues.get(sessionId)
  const next = q?.shift()
  if (!next) {
    queues.delete(sessionId)
    return
  }
  startDelivery(sessionId, next)
}
