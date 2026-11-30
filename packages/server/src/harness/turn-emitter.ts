// Helper every harness driver uses to turn native stream callbacks into a
// well-formed Chunky AgentEvent sequence: one assistant message per text run,
// reasoning blocks closed before text, tool.start/tool.end pairs, and a
// guaranteed close on finish.
import type { MessageEndReason, UsageDelta } from "@chunky/protocol"
import type { Emit } from "../event-emitter.ts"

export class TurnEmitter {
  private assistantOpen = false
  private reasoningOpen = false
  private readonly openTools = new Map<string, string>()
  private readonly answer: string[] = []
  /** Text of the most recent assistant message (what a delegating parent reads). */
  private current: string[] = []
  private sawError: string | null = null

  constructor(private readonly emit: Emit) {}

  private closeReasoning(): void {
    if (!this.reasoningOpen) return
    this.reasoningOpen = false
    this.emit({ type: "reasoning.end" })
  }

  private closeAssistant(reason: MessageEndReason = "complete"): void {
    if (!this.assistantOpen) return
    this.assistantOpen = false
    this.emit({ type: "message.end", reason })
  }

  text(delta: string): void {
    if (!delta) return
    this.closeReasoning()
    if (!this.assistantOpen) {
      this.assistantOpen = true
      this.current = []
      this.emit({ type: "message.start", role: "assistant" })
    }
    this.answer.push(delta)
    this.current.push(delta)
    this.emit({ type: "message.delta", text: delta })
  }

  /** End the current assistant message (e.g. a tool call follows). */
  breakMessage(): void {
    this.closeReasoning()
    this.closeAssistant()
  }

  reasoning(delta: string): void {
    if (!delta) return
    this.closeAssistant()
    if (!this.reasoningOpen) {
      this.reasoningOpen = true
      this.emit({ type: "reasoning.start" })
    }
    this.emit({ type: "reasoning.delta", text: delta })
  }

  toolStart(id: string, name: string, input: unknown): void {
    if (this.openTools.has(id)) return
    this.breakMessage()
    this.openTools.set(id, name)
    this.emit({ type: "tool.start", id, name, input: input ?? {} })
  }

  toolProgress(id: string, chunk: string): void {
    if (!chunk || !this.openTools.has(id)) return
    this.emit({ type: "tool.progress", id, chunk })
  }

  toolEnd(id: string, ok: boolean, output: string, nameIfUnstarted?: string, input?: unknown): void {
    if (!this.openTools.has(id)) {
      if (!nameIfUnstarted) return
      this.toolStart(id, nameIfUnstarted, input)
    }
    this.openTools.delete(id)
    this.emit({ type: "tool.end", id, ok, output: output.length > 20_000 ? `${output.slice(0, 20_000)}\n…(truncated)` : output })
  }

  hasTool(id: string): boolean { return this.openTools.has(id) }

  usage(usage: UsageDelta): void {
    this.emit({ type: "usage.update", usage })
  }

  error(message: string, extra?: { code?: "provider-auth"; provider?: string }): void {
    this.sawError = message
    this.breakMessage()
    this.emit({ type: "error", message, ...(extra ?? {}) })
  }

  get errored(): string | null { return this.sawError }

  /** Close everything; returns the turn's final assistant message. */
  finish(reason: MessageEndReason = "complete"): string {
    this.closeReasoning()
    for (const [id] of this.openTools) this.emit({ type: "tool.end", id, ok: reason === "complete", output: reason === "interrupted" ? "interrupted" : "" })
    this.openTools.clear()
    this.closeAssistant(reason)
    return this.current.join("") || this.answer.join("")
  }
}

/** Abort-aware helper: resolves when the signal fires. */
export function abortPromise(signal: AbortSignal): Promise<"aborted"> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve("aborted")
    signal.addEventListener("abort", () => resolve("aborted"), { once: true })
  })
}

export function stringifyOutput(value: unknown): string {
  if (value == null) return ""
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as any).text === "string" ? (v as any).text : JSON.stringify(v))).join("\n")
  }
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}
