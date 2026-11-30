// @chunky/protocol — multi-harness orchestration contract.
//
// Chunky can drive its own agent loop ("chunky") or hand a whole session to an
// external coding-agent harness (Claude Code, Codex, Cursor, Antigravity, Pi).
// Every harness session is still an ordinary Chunky session: same transcript
// events, same sidebar row, same REST routes. On top of that, any session can
// delegate work to another session in any harness (a "task"), search and read
// other threads, and be owned by a persistent persona.

/** The agent runtimes a session can run on. `chunky` is the built-in loop. */
export type HarnessId = "chunky" | "claude-code" | "codex" | "cursor" | "antigravity" | "pi"

/** Provider ids that the harness drivers register in the provider registry.
 *  They are distinct from the Chunky-native `anthropic`/`codex` providers,
 *  which keep driving Chunky's own loop. */
export const HARNESS_PROVIDER_IDS = {
  "claude-code": "claude-code",
  codex: "codex-cli",
  cursor: "cursor",
  antigravity: "antigravity",
  pi: "pi",
} as const satisfies Record<Exclude<HarnessId, "chunky">, string>

export type HarnessProviderId = (typeof HARNESS_PROVIDER_IDS)[keyof typeof HARNESS_PROVIDER_IDS]

export interface HarnessCapabilities {
  /** Native session can be resumed across turns/server restarts. */
  resume: boolean
  images: boolean
  /** The harness can call Chunky's orchestration MCP tools. */
  orchestrationTools: boolean
  interrupt: boolean
  /** Reasoning effort knob is honored. */
  effort: boolean
}

/** One row of GET ROUTES.harnesses. */
export interface HarnessInfo {
  id: Exclude<HarnessId, "chunky">
  providerId: string
  label: string
  installed: boolean
  version?: string
  binaryPath?: string
  /** "ok" when the harness reports a usable sign-in, "missing" when it clearly
   *  does not, "unknown" when it can only be learned by running a turn. */
  auth: "ok" | "missing" | "unknown"
  detail?: string
  installHint?: string
  capabilities: HarnessCapabilities
  enabled: boolean
}
export interface HarnessesResponse { harnesses: HarnessInfo[] }

// ---- tasks (cross-session delegation) ----

export type OrchestrationTaskStatus = "running" | "completed" | "failed" | "cancelled"

/** A unit of delegated work: the parent session asked a child session (in any
 *  harness) to do something and will be notified when it finishes. */
export interface OrchestrationTask {
  taskId: string
  parentSessionId: string
  childSessionId: string
  title: string
  role?: string
  provider: string
  model?: string
  personaId?: string
  status: OrchestrationTaskStatus
  /** Final assistant message of the child's run (truncated). */
  result?: string
  outputSchema?: Record<string, unknown>
  output?: unknown
  outputMissing?: boolean
  error?: string
  createdAt: number
  completedAt?: number
  /** True once the completion was delivered to (or read by) the parent. */
  delivered: boolean
}
export interface SessionTasksResponse { tasks: OrchestrationTask[]; parent?: OrchestrationTask }

// ---- thread search ----

export interface ThreadSearchHit {
  sessionId: string
  title: string
  /** FTS snippet; matched terms are wrapped in « ». */
  snippet: string
  workspace: string | null
  lastActivity: number
  provider?: string
  personaId?: string
  parentSessionId?: string
}
export interface ThreadSearchResponse { query: string; hits: ThreadSearchHit[] }

// ---- personas ----

export type PersonaOwnershipKind = "repo" | "area" | "project"
export interface PersonaOwnership {
  kind: PersonaOwnershipKind
  /** Repo id/path for `repo`; a free-form name for `area`/`project`. */
  ref: string
  label?: string
}

/** A persistent agent identity: a driver (harness + model), standing
 *  instructions, durable memory, and the areas/projects it owns. A persona has a
 *  long-lived "home" thread it is addressed through and can orchestrate other
 *  threads from. */
export interface Persona {
  id: string
  /** Short @handle, unique, lowercase. */
  handle: string
  name: string
  emoji?: string
  driver: { provider: string; model?: string; effort?: string }
  instructions: string
  /** Durable notes the persona maintains about its areas (it can edit them). */
  memory: string
  owns: PersonaOwnership[]
  homeSessionId?: string
  /** When set, the persona is woken this often to check on its areas. */
  heartbeatMinutes?: number | null
  enabled: boolean
  createdAt: number
  updatedAt: number
  lastHeartbeatAt?: number
}
export type PersonaInput = Partial<Omit<Persona, "id" | "createdAt" | "updatedAt" | "lastHeartbeatAt">> & { handle?: string; name?: string }

export type PersonaUpdateKind = "update" | "blocker" | "done" | "question"
export interface PersonaUpdate {
  id: string
  personaId: string
  sessionId?: string
  kind: PersonaUpdateKind
  text: string
  createdAt: number
}
export interface PersonasResponse { personas: Persona[] }
export interface PersonaUpdatesResponse { updates: PersonaUpdate[] }
export interface PersonaMessageRequest { text: string }
export interface PersonaMessageResponse { sessionId: string; delivered: "now" | "queued" }

export const ORCHESTRATION_ROUTES = {
  harnesses: `/api/harnesses`,
  search: `/api/search`,
  sessionTasks: (id: string) => `/api/sessions/${encodeURIComponent(id)}/tasks`,
  tasks: `/api/tasks`,
  task: (id: string) => `/api/tasks/${encodeURIComponent(id)}`,
  taskCancel: (id: string) => `/api/tasks/${encodeURIComponent(id)}/cancel`,
  personas: `/api/personas`,
  persona: (id: string) => `/api/personas/${encodeURIComponent(id)}`,
  personaMessage: (id: string) => `/api/personas/${encodeURIComponent(id)}/message`,
  personaHeartbeat: (id: string) => `/api/personas/${encodeURIComponent(id)}/heartbeat`,
  personaUpdates: (id: string) => `/api/personas/${encodeURIComponent(id)}/updates`,
  updates: `/api/updates`,
  sessionPersona: (id: string) => `/api/sessions/${encodeURIComponent(id)}/persona`,
  /** Streamable-HTTP MCP endpoint served to harness agents (per-run bearer token). */
  mcp: `/mcp`,
} as const
