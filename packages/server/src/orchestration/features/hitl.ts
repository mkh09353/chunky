import { z } from "zod"
import { Store } from "../../store.ts"
import { sessionTurnSignal } from "../../session-bus.ts"
import { Tasks } from "../db.ts"
import { mutateQueue, promoteQueuedPrompt, queueEntries, type QueueAction } from "../hitl-delivery.ts"
import { answerRequest, askRequest, cancelRequest, getRequest, listRequests } from "../hitl-requests.ts"
import type { OrchestrationContext, OrchestrationTool, RouteHandler } from "../tool-types.ts"
import { resolveSessionRef } from "../tools.ts"

const question = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  multiSelect: z.boolean().optional(),
  allowFreeText: z.boolean().optional(),
})

function caller(ctx: OrchestrationContext): string {
  if (!ctx.sessionId) throw new Error("this tool needs a calling session")
  return ctx.sessionId
}

function canRead(callerId: string, sessionId: string): boolean {
  return callerId === sessionId || Tasks.forChild(sessionId)?.parentSessionId === callerId
}

const queuePatch = z.object({
  text: z.string().refine((text) => !!text.trim(), "text must not be empty").optional(),
  before_entry_id: z.string().optional(),
  version: z.number().int().positive().optional(),
})

export const TOOLS: OrchestrationTool[] = [
  {
    name: "ask_user",
    description: "Ask one or more questions and wait for a response before continuing. In a delegated thread the direct parent is also notified. Questions without options accept free text.",
    shape: { title: z.string().optional(), questions: z.array(question).min(1) },
    async handler(ctx, args) {
      const sessionId = caller(ctx)
      const questions = z.array(question).parse(args.questions).map((q) => ({
        ...q, allowFreeText: q.options?.length ? q.allowFreeText ?? false : true,
      }))
      return JSON.stringify(await askRequest(sessionId, { kind: "question", title: args.title, questions }, sessionTurnSignal(sessionId)))
    },
  },
  {
    name: "pending_request",
    description: "List or read questions in your thread or direct children's threads. Respond only to a direct child's pending question. Answers map question IDs to a string or array of strings.",
    shape: {
      action: z.enum(["list", "read", "respond"]),
      session_id: z.string().optional(),
      request_id: z.string().optional(),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
    },
    async handler(ctx, args) {
      const id = caller(ctx)
      if (args.action === "list") {
        const sessions = args.session_id ? [resolveSessionRef(args.session_id)] : [id, ...Tasks.forParent(id).map((t) => t.childSessionId)]
        if (sessions.some((sessionId) => !canRead(id, sessionId))) throw new Error("request access is limited to your thread and direct children")
        return JSON.stringify(sessions.flatMap((sessionId) => listRequests(sessionId).filter((r) => r.status === "pending")))
      }
      const request = typeof args.request_id === "string" ? getRequest(args.request_id) : null
      if (!request || !canRead(id, request.sessionId)) throw new Error("unknown request")
      if (args.action === "read") return JSON.stringify(request)
      if (Tasks.forChild(request.sessionId)?.parentSessionId !== id) throw new Error("only the direct parent can respond")
      if (request.questions.some((q) => q.sensitive)) throw new Error("this question needs a response from the user")
      if (request.status !== "pending") throw new Error(`request is already ${request.status}`)
      const updated = answerRequest(request, args.answers, id)
      if (!updated) throw new Error("request has already resolved")
      return JSON.stringify(updated)
    },
  },
  {
    name: "thread_queue",
    description: "List, read, edit, cancel, reorder or promote queued prompts. Reorder moves an entry before before_entry_id, or to the end when omitted. Promote steers when possible or moves the entry to the front.",
    shape: {
      session_id: z.string().optional(),
      entry_id: z.string().optional(),
      action: z.enum(["list", "read", "edit", "cancel", "reorder", "promote"]),
      ...queuePatch.shape,
    },
    async handler(ctx, args) {
      const sessionId = args.session_id ? resolveSessionRef(args.session_id) : caller(ctx)
      const action: QueueAction = args.action
      if (action === "list") return JSON.stringify(queueEntries(sessionId))
      if (!args.entry_id) throw new Error("entry_id is required")
      if (action === "read") {
        const entry = queueEntries(sessionId).find((e) => e.id === args.entry_id)
        if (!entry) throw new Error("unknown queue entry")
        return JSON.stringify(entry)
      }
      if (action === "promote") return JSON.stringify({ outcome: await promoteQueuedPrompt(sessionId, args.entry_id, "steer") })
      if (action === "edit" && !args.text?.trim()) throw new Error("text is required")
      const entries = mutateQueue(sessionId, action, args.entry_id, { text: args.text, beforeId: args.before_entry_id, version: args.version })
      if (!entries) throw new Error("queue entry changed or no longer exists")
      return JSON.stringify({ entries })
    },
  },
]

const requestsRoute: RouteHandler = async (req, { pathname }, json) => {
  const session = pathname.match(/^\/api\/sessions\/([^/]+)\/requests$/)
  if (session && req.method === "GET") {
    const id = decodeURIComponent(session[1]!)
    return Store.exists(id) || Store.isArchived(id) ? json({ requests: listRequests(id) }) : json({ error: "unknown session" }, 404)
  }
  const match = pathname.match(/^\/api\/requests\/([^/]+)\/(answer|cancel)$/)
  if (!match || req.method !== "POST") return null
  const request = getRequest(decodeURIComponent(match[1]!))
  if (!request) return json({ error: "unknown request" }, 404)
  if (request.status !== "pending") return json({ error: `request is already ${request.status}` }, 409)
  try {
    const updated = match[2] === "answer" ? answerRequest(request, (await req.json())?.answers, "user") : cancelRequest(request)
    return updated ? json({ request: updated }) : json({ error: "request has already resolved" }, 409)
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 400)
  }
}

const queueRoute: RouteHandler = async (req, { pathname }, json) => {
  const match = pathname.match(/^\/api\/sessions\/([^/]+)\/queue(?:\/([^/]+)(\/reorder)?)?$/)
  if (!match) return null
  const sessionId = decodeURIComponent(match[1]!)
  if (!match[2] && req.method === "GET") {
    return Store.exists(sessionId) ? json({ entries: queueEntries(sessionId) }) : json({ error: "unknown session" }, 404)
  }
  const action = match[3] && req.method === "POST" ? "reorder" : match[2] && !match[3] && req.method === "PATCH" ? "edit" : null
  if (!action) return null
  if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
  const body = queuePatch.safeParse(await req.json().catch(() => null))
  if (!body.success || (action === "edit" && !body.data.text)) return json({ error: "invalid queue update" }, 400)
  const entries = mutateQueue(sessionId, action, decodeURIComponent(match[2]!), {
    text: body.data.text, beforeId: body.data.before_entry_id, version: body.data.version,
  })
  return entries ? json({ entries }) : json({ error: "queue entry changed or no longer exists" }, 409)
}

export const ROUTES = [requestsRoute, queueRoute]
