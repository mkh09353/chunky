import type { PromoteQueueResult, QueueEntry } from "@chunky/protocol"
import type { PendingPrompt, PromptQueue } from "../prompt-queue.ts"
import { sessionIsRunning } from "../session-bus.ts"

export type HitlMessage = Pick<PendingPrompt, "prompt" | "shown" | "from" | "images" | "render" | "beforeStart" | "done">

export interface HitlDelivery {
  steer(sessionId: string, message: HitlMessage, delivery: "steer" | "interject"): Promise<{ done: Promise<void> } | null>
  enqueue(sessionId: string, message: HitlMessage): "now" | "queued"
  queue(sessionId: string): PromptQueue | undefined
  changed(sessionId: string): void
  start(sessionId: string, message: HitlMessage): void
}

let delivery: HitlDelivery
export function installHitlDelivery(impl: HitlDelivery): void { delivery = impl }
export function hitlDelivery(): HitlDelivery { return delivery }

export type QueueAction = "list" | "read" | "edit" | "cancel" | "reorder" | "promote"
export function queueEntries(sessionId: string): QueueEntry[] { return delivery.queue(sessionId)?.snapshot() ?? [] }

export async function promoteQueuedPrompt(sessionId: string, id: string, mode: "steer" | "interject"): Promise<PromoteQueueResult["outcome"]> {
  const queue = delivery.queue(sessionId)
  if (!queue) return "not-found"
  const claimed = queue.take(id)
  if (claimed.outcome !== "removed") return claimed.outcome === "drained" ? "already-running" : "not-found"
  const { entry } = claimed
  const steered = await delivery.steer(sessionId, entry, mode)
  if (!steered && sessionIsRunning(sessionId)) {
    queue.restoreAtFront(entry)
    delivery.changed(sessionId)
    return "queued"
  }
  queue.completePromotion(id)
  delivery.changed(sessionId)
  if (steered) void steered.done.then(entry.done, entry.done)
  else delivery.start(sessionId, entry)
  return "promoted"
}

export function mutateQueue(
  sessionId: string,
  action: "edit" | "cancel" | "reorder",
  id: string,
  args: { text?: string; beforeId?: string; version?: number },
): QueueEntry[] | null {
  const queue = delivery.queue(sessionId)
  if (!queue) return null
  if (action === "cancel") {
    const entry = queue.remove(id)
    if (!entry) return null
    entry.done?.()
  } else if (action === "edit" ? !queue.edit(id, args.text!, args.version) : !queue.reorder(id, args.beforeId, args.version)) {
    return null
  }
  delivery.changed(sessionId)
  return queue.snapshot()
}
