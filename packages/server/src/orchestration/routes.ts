// REST surface for the desktop app (and any client): harness status, thread
// search, tasks, personas and the persona update feed. Mounted by index.ts
// after the server-token check.
import type { PersonaInput, SessionSummary } from "@chunky/protocol"
import { ORCHESTRATION_ROUTES } from "@chunky/protocol"
import { Store } from "../store.ts"
import { sessionIsRunning } from "../session-bus.ts"
import { Personas, Tasks } from "./db.ts"
import { readThread, searchThreads } from "./search.ts"
import { cancelTask, taskStatus } from "./tasks.ts"
import { createPersona, ensureHomeSession, heartbeat, messagePersona, updatePersona } from "./personas.ts"
import { harnessInfos } from "../harness/registry.ts"
import { FEATURE_ROUTES } from "./tool-registry.ts"
import { threadOrganization } from "./thread-organization.ts"
import { hasPendingRequest } from "./hitl-requests.ts"
import { usageHoldFor } from "../usage-holds.ts"

let sessionChanged: (sessionId: string) => void = () => {}
/** index.ts installs its shell-change fan-out so task/persona changes refresh sidebars. */
export function installOrchestrationNotifier(fn: (sessionId: string) => void): void { sessionChanged = fn }
export function notifyOrchestrationChange(sessionId: string): void { try { sessionChanged(sessionId) } catch {} }

/** Extra SessionSummary fields: task lineage, pinned provider, persona. */
export function orchestrationFields(sessionId: string): Partial<SessionSummary> {
  const out: Partial<SessionSummary> = {}
  try {
    Object.assign(out, threadOrganization(sessionId))
    if (hasPendingRequest(sessionId)) out.hasPendingRequest = true
    const link = Tasks.forChild(sessionId)
    if (link) { out.parentSessionId = link.parentSessionId; out.taskId = link.taskId; out.taskStatus = link.status }
    const pinned = Store.pinnedSelectionOf(sessionId)
    if (pinned?.provider) { out.provider = pinned.provider; if (pinned.model) out.model = pinned.model }
    const persona = Personas.forSession(sessionId)
    if (persona) out.personaId = persona.id
    const hold = usageHoldFor(sessionId)
    if (hold) out.usageHold = hold
  } catch { /* never break a session list */ }
  return out
}

type Json = (body: unknown, status?: number) => Response

async function body<T>(req: Request): Promise<T | null> {
  try { return (await req.json()) as T } catch { return null }
}

export async function handleOrchestrationRoute(req: Request, url: URL, json: Json): Promise<Response | null> {
  const { pathname } = url
  const R = ORCHESTRATION_ROUTES
  try {
    for (const route of FEATURE_ROUTES) {
      const handled = await route(req, url, json)
      if (handled) return handled
    }
    if (pathname === R.harnesses && req.method === "GET") {
      return json({ harnesses: await harnessInfos(url.searchParams.get("refresh") === "1") })
    }
    if (pathname === R.search && req.method === "GET") {
      const q = url.searchParams.get("q") ?? ""
      const limit = Number(url.searchParams.get("limit") ?? 20)
      return json({ query: q, hits: q.trim() ? searchThreads(q, { limit, workspace: url.searchParams.get("workspace") ?? undefined }) : [] })
    }
    if (pathname === R.tasks && req.method === "GET") return json({ tasks: Tasks.recent(Number(url.searchParams.get("limit") ?? 100)) })
    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(\/cancel)?$/)
    if (taskMatch) {
      const id = decodeURIComponent(taskMatch[1]!)
      if (taskMatch[2] && req.method === "POST") return json({ task: await cancelTask(id, "cancelled by user") })
      if (!taskMatch[2] && req.method === "GET") {
        const task = Tasks.resolve(id)
        return task ? json({ task: task.status === "running" ? taskStatus(task.taskId) : task }) : json({ error: "not found" }, 404)
      }
    }
    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(tasks|persona|transcript)$/)
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!)
      if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      if (sessionMatch[2] === "tasks" && req.method === "GET") {
        const parent = Tasks.forChild(sessionId)
        return json({ tasks: Tasks.forParent(sessionId), ...(parent ? { parent } : {}) })
      }
      if (sessionMatch[2] === "persona") {
        if (req.method === "GET") return json({ persona: Personas.forSession(sessionId) })
        if (req.method === "POST") {
          const b = await body<{ personaId?: string | null }>(req)
          const p = b?.personaId ? Personas.resolve(b.personaId) : null
          if (b?.personaId && !p) return json({ error: "unknown persona" }, 404)
          Personas.assign(sessionId, p?.id ?? null)
          notifyOrchestrationChange(sessionId)
          return json({ persona: p })
        }
      }
      if (sessionMatch[2] === "transcript" && req.method === "GET") {
        const after = url.searchParams.get("after")
        return json(readThread(sessionId, sessionIsRunning(sessionId), { afterSeq: after ? Number(after) : undefined, includeTools: url.searchParams.get("tools") === "1" }))
      }
    }
    if (pathname === R.personas) {
      if (req.method === "GET") return json({ personas: Personas.list() })
      if (req.method === "POST") {
        const b = await body<PersonaInput>(req)
        if (!b) return json({ error: "invalid JSON" }, 400)
        return json({ persona: createPersona(b) })
      }
    }
    if (pathname === R.updates && req.method === "GET") return json({ updates: Personas.updates(undefined, Number(url.searchParams.get("limit") ?? 100)) })
    const personaMatch = pathname.match(/^\/api\/personas\/([^/]+)(?:\/(message|heartbeat|updates|home))?$/)
    if (personaMatch) {
      const ref = decodeURIComponent(personaMatch[1]!)
      const persona = Personas.resolve(ref)
      if (!persona) return json({ error: "unknown persona" }, 404)
      const sub = personaMatch[2]
      if (!sub) {
        if (req.method === "GET") return json({ persona })
        if (req.method === "PATCH") {
          const b = await body<PersonaInput>(req)
          if (!b) return json({ error: "invalid JSON" }, 400)
          return json({ persona: updatePersona(persona.id, b) })
        }
        if (req.method === "DELETE") return json({ ok: Personas.delete(persona.id) })
      }
      if (sub === "message" && req.method === "POST") {
        const b = await body<{ text?: string }>(req)
        if (!b?.text?.trim()) return json({ error: "text is required" }, 400)
        return json(messagePersona(persona.id, b.text, "user"))
      }
      if (sub === "home" && req.method === "POST") return json({ sessionId: ensureHomeSession(persona) })
      if (sub === "heartbeat" && req.method === "POST") return json(heartbeat(persona.id, true))
      if (sub === "updates" && req.method === "GET") return json({ updates: Personas.updates(persona.id, Number(url.searchParams.get("limit") ?? 50)) })
    }
  } catch (err) {
    return json({ error: (err as Error)?.message ?? String(err) }, 400)
  }
  return null
}
