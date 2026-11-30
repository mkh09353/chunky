import type { InterjectionBuffer, PendingInterjection } from "./prompt-queue.ts"

/** A running STEER is an interjection plus a best-effort delegate detach. It
 * never owns or touches the run controller. */
export function steerAtBoundary(
  buffer: InterjectionBuffer,
  note: PendingInterjection,
  detachDelegate: () => boolean,
): boolean {
  buffer.push(note)
  return detachDelegate()
}
