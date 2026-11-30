import { randomUUID } from "node:crypto"
import type { SecretRequestEvent } from "@chunky/protocol"
import { emitLiveToSession } from "./session-bus.ts"
import { saveSecretFields } from "./secret-store.ts"

type RequestOptions = Pick<SecretRequestEvent, "sessionId" | "label" | "reason" | "fields" | "url"> & {
  timeoutMs: number
  delivery: "ref" | "file"
}
type Result = "cancelled" | "timeout" | Record<string, string>
interface PendingRequest {
  options: RequestOptions
  resolve: (result: Result) => void
  timer: ReturnType<typeof setTimeout>
}

const pending = new Map<string, PendingRequest>()

function finish(id: string, result: Result): void {
  const request = pending.get(id)
  if (!request) return
  pending.delete(id)
  clearTimeout(request.timer)
  request.resolve(result)
  const { sessionId } = request.options
  emitLiveToSession(sessionId, { type: "app.secret_request_closed", sessionId, requestId: id })
}

export function requestSecret(options: RequestOptions): Promise<Result> {
  const { sessionId, label, reason, fields, url, timeoutMs } = options
  const requestId = randomUUID()
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(requestId, "timeout"), timeoutMs)
    timer.unref()
    pending.set(requestId, { options, resolve, timer })
    try {
      emitLiveToSession(sessionId, {
        type: "app.request_secret", sessionId, requestId, label, reason, fields, url,
        expiresAt: Date.now() + timeoutMs,
      })
    } catch (error) {
      pending.delete(requestId)
      clearTimeout(timer)
      throw error
    }
  })
}

export function cancelSecretRequests(sessionId: string): void {
  for (const [id, request] of pending) {
    if (request.options.sessionId === sessionId) finish(id, "cancelled")
  }
}

export function answerSecretRequest(id: string, body: unknown): { error: string; status: number } | null {
  const request = pending.get(id)
  if (!request) return { error: "Secret request has expired or already closed.", status: 404 }
  if (!body || typeof body !== "object") return { error: "Invalid secret response.", status: 400 }
  if ("cancel" in body && body.cancel === true) {
    finish(id, "cancelled")
    return null
  }
  const values = "values" in body ? body.values as Record<string, unknown> : null
  const { label, fields, delivery } = request.options
  if (!values || typeof values !== "object" || Object.keys(values).length !== fields.length ||
    !fields.every(({ name }) => {
      const value = values[name]
      return Object.hasOwn(values, name) && typeof value === "string" && value.trim() && value.length <= 65_536 && !/[\r\n\0]/.test(value)
    })) {
    return { error: "Enter one non-empty, single-line value per field.", status: 400 }
  }
  let result: Record<string, string>
  try {
    result = saveSecretFields(label, fields, values as Record<string, string>, delivery)
  } catch {
    return { error: "Could not store the requested secret.", status: 500 }
  }
  finish(id, result)
  return null
}
