// Personas: persistent agent identities ("owners"). A persona couples a driver
// (any harness + model) with standing instructions, durable memory, and the
// repos/areas/projects it owns. It is addressed through a long-lived home
// thread, can orchestrate other threads with the delegation tools, posts status
// updates to a feed, and can be woken on a heartbeat to check on its areas.
import { randomUUID } from "node:crypto"
import type { Persona, PersonaInput, PersonaUpdate, PersonaUpdateKind } from "@chunky/protocol"
import { Store } from "../store.ts"
import { activeRepo, repoById } from "../repos.ts"
import { busInstalled, deliverToSession, emitToSession, sessionIsRunning } from "../session-bus.ts"
import { activeSelection } from "../providers/registry.ts"
import { Personas, Tasks } from "./db.ts"
import { resolveSelection } from "./tasks.ts"

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 32)
}

export function createPersona(input: PersonaInput): Persona {
  const name = input.name?.trim()
  if (!name) throw new Error("name is required")
  const handle = normalizeHandle(input.handle ?? name)
  if (!HANDLE_RE.test(handle)) throw new Error("handle must be 1-32 chars of a-z, 0-9, _ or -")
  if (Personas.byHandle(handle)) throw new Error(`@${handle} already exists`)
  const now = Date.now()
  return Personas.put({
    id: randomUUID(),
    handle,
    name,
    ...(input.emoji ? { emoji: input.emoji } : {}),
    driver: input.driver?.provider ? input.driver : { provider: "chunky" },
    instructions: input.instructions ?? "",
    memory: input.memory ?? "",
    owns: Array.isArray(input.owns) ? input.owns : [],
    heartbeatMinutes: input.heartbeatMinutes ?? null,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  })
}

export function updatePersona(ref: string, patch: PersonaInput): Persona {
  const current = Personas.resolve(ref)
  if (!current) throw new Error(`unknown persona "${ref}"`)
  let handle = current.handle
  if (patch.handle !== undefined) {
    handle = normalizeHandle(patch.handle)
    if (!HANDLE_RE.test(handle)) throw new Error("handle must be 1-32 chars of a-z, 0-9, _ or -")
    const clash = Personas.byHandle(handle)
    if (clash && clash.id !== current.id) throw new Error(`@${handle} already exists`)
  }
  const next: Persona = {
    ...current,
    ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
    handle,
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: Date.now(),
  } as Persona
  const saved = Personas.put(next)
  // Driver changes apply to the home thread's next turn.
  if (patch.driver && saved.homeSessionId && Store.exists(saved.homeSessionId)) pinDriver(saved.homeSessionId, saved)
  return saved
}

function pinDriver(sessionId: string, persona: Persona): void {
  if (persona.driver.provider === "chunky" && !persona.driver.model) {
    Store.pinSelection(sessionId, null)
    return
  }
  Store.pinSelection(sessionId, resolveSelection(persona.driver, activeSelection()))
}

/** First owned repo (registered id or path), else the active repo. */
export function personaWorkspace(persona: Persona): string | null {
  for (const own of persona.owns) {
    if (own.kind !== "repo") continue
    const repo = repoById(own.ref)
    if (repo) return repo.path
    if (own.ref.startsWith("/")) return own.ref
  }
  return activeRepo()?.path ?? null
}

/** The persona's long-lived thread, created on first use. */
export function ensureHomeSession(persona: Persona): string {
  if (persona.homeSessionId && Store.exists(persona.homeSessionId)) return persona.homeSessionId
  const id = randomUUID()
  const workspace = personaWorkspace(persona)
  Store.createSession(id, `${persona.emoji ? `${persona.emoji} ` : ""}@${persona.handle}`, workspace, workspace ? "repository" : "none")
  Store.setTitle(id, `${persona.emoji ? `${persona.emoji} ` : ""}@${persona.handle}`)
  pinDriver(id, persona)
  Personas.assign(id, persona.id)
  Personas.put({ ...persona, homeSessionId: id, updatedAt: Date.now() })
  return id
}

export function messagePersona(ref: string, text: string, from = "user"): { sessionId: string; delivered: "now" | "queued" } {
  const persona = Personas.resolve(ref)
  if (!persona) throw new Error(`unknown persona "${ref}"`)
  if (!persona.enabled) throw new Error(`@${persona.handle} is disabled`)
  const sessionId = ensureHomeSession(Personas.get(persona.id)!)
  const { delivered } = deliverToSession(sessionId, { prompt: text, shown: text, from })
  return { sessionId, delivered }
}

export function postPersonaUpdate(personaId: string, sessionId: string | undefined, kind: PersonaUpdateKind, text: string): PersonaUpdate {
  const update = Personas.addUpdate({ id: randomUUID(), personaId, ...(sessionId ? { sessionId } : {}), kind, text })
  if (sessionId && busInstalled()) {
    try { emitToSession(sessionId, { type: "persona.update", update }) } catch {}
  }
  return update
}

/** The block appended to the system/developer prompt of every persona-owned session. */
export function personaPromptBlock(persona: Persona, sessionId: string): string {
  const owns = persona.owns.length
    ? persona.owns.map((o) => `- ${o.kind}: ${o.label ?? o.ref}${o.label && o.label !== o.ref ? ` (${o.ref})` : ""}`).join("\n")
    : "- (nothing assigned yet)"
  const isHome = persona.homeSessionId === sessionId
  return [
    `<persona handle="@${persona.handle}" name="${persona.name}">`,
    `You are ${persona.name} (@${persona.handle}), a persistent agent persona inside Chunky. You keep the same identity, instructions, and memory across every thread you run in.`,
    isHome
      ? `This is your HOME thread: people and other agents address you here. You own the areas below — drive them: break work down, delegate it to threads in the best harness (delegate_task), check results, and keep owners informed.`
      : `This thread is one of your working threads (your home thread is ${persona.homeSessionId ?? "not created yet"}).`,
    ``,
    `## Standing instructions`,
    persona.instructions.trim() || "(none)",
    ``,
    `## You own`,
    owns,
    ``,
    `## Your memory (durable; update it with persona_memory when something is worth keeping)`,
    persona.memory.trim() || "(empty)",
    ``,
    `## Reporting`,
    `Post meaningful progress, blockers, questions and completions with persona_post_update — that is the feed your owner reads. Don't post noise.`,
    `</persona>`,
  ].join("\n")
}

export function personaForSession(sessionId: string): Persona | null {
  return Personas.forSession(sessionId)
}

function heartbeatPrompt(persona: Persona): string {
  const tasks = Tasks.recent(200).filter((t) => t.personaId === persona.id || t.parentSessionId === persona.homeSessionId)
  const running = tasks.filter((t) => t.status === "running")
  const recent = tasks.filter((t) => t.status !== "running" && (t.completedAt ?? 0) > (persona.lastHeartbeatAt ?? 0))
  const line = (t: (typeof tasks)[number]) => `- [${t.status}] ${t.title} (task ${t.taskId.slice(0, 8)}, ${t.provider}${t.model ? `/${t.model}` : ""})`
  return [
    `<heartbeat persona="@${persona.handle}" at="${new Date().toISOString()}">`,
    `Scheduled check-in on the areas you own.`,
    running.length ? `Running tasks:\n${running.map(line).join("\n")}` : `No running tasks.`,
    recent.length ? `Finished since your last check-in:\n${recent.map(line).join("\n")}` : ``,
    `</heartbeat>`,
    `Decide whether anything needs action (new delegations, follow-ups, reviews). If something changed, post one concise persona_post_update. If nothing needs doing, reply "nothing to do" and stop.`,
  ].filter(Boolean).join("\n")
}

/** Run one heartbeat now (no-op while the home thread is busy). */
export function heartbeat(ref: string, force = false): { sessionId: string; delivered: boolean } {
  const persona = Personas.resolve(ref)
  if (!persona) throw new Error(`unknown persona "${ref}"`)
  const sessionId = ensureHomeSession(persona)
  const fresh = Personas.get(persona.id)!
  if (!force && sessionIsRunning(sessionId)) return { sessionId, delivered: false }
  deliverToSession(sessionId, { prompt: heartbeatPrompt(fresh), shown: "♥ heartbeat", from: "heartbeat" })
  Personas.put({ ...fresh, lastHeartbeatAt: Date.now() })
  return { sessionId, delivered: true }
}

let timer: ReturnType<typeof setInterval> | null = null

/** Check every minute for personas whose heartbeat is due. */
export function startPersonaScheduler(intervalMs = 60_000): void {
  if (timer || process.env.CHUNKY_DISABLE_PERSONA_HEARTBEAT === "1") return
  timer = setInterval(() => {
    if (!busInstalled()) return
    const now = Date.now()
    for (const p of Personas.list()) {
      if (!p.enabled || !p.heartbeatMinutes || p.heartbeatMinutes <= 0) continue
      if (now - (p.lastHeartbeatAt ?? p.createdAt) < p.heartbeatMinutes * 60_000) continue
      try { heartbeat(p.id) } catch {}
    }
  }, intervalMs)
  timer.unref?.()
}

export function stopPersonaScheduler(): void {
  if (timer) clearInterval(timer)
  timer = null
}
