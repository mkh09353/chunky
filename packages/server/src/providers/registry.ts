// Provider registry — the seam OAuth providers plug into, now also the seam the
// /model picker plugs into.
//
// Each provider owns: how it authenticates (ready/login/token injection), what
// MODELS it can serve (listModels), and how to build a ready BaseChatModel for a
// chosen model + reasoning options (buildModel). The rest of the app only calls
// resolveModel()/listProviders()/listModelsFor() and the selection getters — it
// never sees how a provider authenticates or which models.dev entry backs a
// model. Selection (active provider + per-provider model/effort/speed) is
// persisted via ./settings so it survives a restart.
import type { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { ChatOpenAI } from "@langchain/openai"
import type { AgentEvent, LoginInitiation, ProviderAuthInfo } from "@chunky/protocol"
import { providerAuthLabel } from "./auth-error.ts"
import { enrichModels, type ModelInfo } from "./models-catalog.ts"
import { chatOptionsFor } from "./model-options.ts"
import { assertSelectionAllowed, incognitoAllowlistFor, isIncognitoSession, providerScope } from "../incognito.ts"
import {
  isProviderEnabled,
  getAdvisor,
  getSolo,
  getSoloAdvisor,
  getEffectiveReview,
  getSidekick,
  getSidekickSeats,
  persistedProvider,
  selectionFor,
  setPersistedProvider,
  setSelectionFor,
  modelCatalogFor,
  type Effort,
  type ModelSelection,
  type Speed,
  loadSettings,
  type CustomProvider,
  type AdvisorConfig,
  type ReviewConfig,
  type SidekickConfig,
  type SidekickSeat,
} from "../settings.ts"
import { AuthStore } from "./auth-store.ts"
import { telnyxProvider } from "./telnyx.ts"
import { opencodeGoProvider } from "./opencode-go.ts"
import { Store } from "../store.ts"

export type { LoginInitiation } from "@chunky/protocol"
export type { ModelInfo } from "./models-catalog.ts"
export type { Effort, ModelSelection, Speed } from "../settings.ts"

export function isSolo(sessionId?: string): boolean {
  if (sessionId) {
    const mode = Store.agentConfigOf(sessionId)
    // A pinned mode is a complete preset. Honor its own solo flag even when the
    // executor provider is not registered — falling through to the global default
    // would report a mode-backed session as solo and suppress its delegates.
    if (mode) return mode.selection.solo === true
    const pinned = Store.pinnedSelectionOf(sessionId)
    if (pinned && getProvider(pinned.provider)) return pinned.solo === true
  }
  return getSolo()
}

/** A complete, immutable model choice for one agent run. Keeping the provider
 * alongside its model knobs lets a root run snapshot its choice once and lets a
 * child deliberately choose a different provider without consulting global
 * settings mid-run. */
export type AgentSelection = Readonly<{ provider: string } & ModelSelection>

/** Optional model-choice fields accepted when spawning a child. Omitted fields
 * inherit from the caller (or, when changing providers, that provider's saved
 * selection). */
export interface AgentSelectionOverride {
  provider?: string
  model?: string
  effort?: Effort
  speed?: Speed
}

interface ProviderBase {
  id: string
  label: string
  /** Billing route used by automatic workflow routing. Free models may override a metered provider. */
  billing: "subscription" | "metered" | "unknown"
  /** True once this provider has usable credentials (API key present / logged in). */
  ready: () => boolean
  /** The models this provider can serve, enriched with capability metadata. */
  listModels: () => Promise<ModelInfo[]>
  /**
   * Preflight the credentials before a run: refresh an expiring OAuth token, or
   * throw if it can't (revoked / no refresh token). Called synchronously at the
   * start of a turn so an unusable token surfaces a clean "run /login" error
   * instead of hanging inside the streaming request. No-op for API-key providers.
   */
  ensureAuth?: () => Promise<void>
  /** Cached verified sign-in state (never probes). Providers without it are
   *  synthesized from `ready()` by providerAuthInfo(). */
  authInfo?: () => ProviderAuthInfo
  /** Initiate a login flow (OAuth providers only). Optional method: "device" | "browser". */
  login?: (method?: string) => Promise<LoginInitiation>
  /** Provider-owned sign-out (e.g. `claude auth logout`) run in addition to AuthStore removal. */
  logout?: () => Promise<void>
}

/** Verified sign-in state for any provider: the provider's own cached view when
 *  it has one, else "ok"/"missing" from credential presence. */
export function providerAuthInfo(provider: Pick<ProviderDef, "ready" | "authInfo" | "login">): ProviderAuthInfo {
  if (provider.authInfo) return provider.authInfo()
  return provider.ready()
    ? { state: "ok", canLogin: Boolean(provider.login) }
    : { state: "missing", canLogin: Boolean(provider.login) }
}

/** The single actionable `error` event for a failed sign-in preflight
 *  (ensureAuth threw): clients key on `code`/`provider` to offer re-login. */
export function providerAuthErrorEvent(provider: string, error: unknown): Extract<AgentEvent, { type: "error" }> {
  const detail = (error as Error)?.message ?? String(error)
  return {
    type: "error",
    code: "provider-auth",
    provider,
    message: `${providerAuthLabel(provider, getProvider(provider)?.label)}: ${detail}`,
  }
}

/** `ready` for list/status rows: a verified failure overrides credential presence. */
export function providerReady(provider: Pick<ProviderDef, "ready"> & { id?: string }, auth: ProviderAuthInfo): boolean {
  if (provider.id && !isProviderEnabled(provider.id)) return false
  if (auth.state === "ok") return true
  if (auth.state === "expired" || auth.state === "missing") return false
  return provider.ready()
}

/** LangChain providers build a chat model; alternate providers own the whole
 * agent loop and cannot accidentally be resolved as a chat model. */
export type ProviderDef = ProviderBase &
  (
    | {
        runtime?: "langchain"
        buildModel: (selection: ModelSelection, sessionId?: string) => BaseChatModel
      }
    | {
        runtime: "anthropic-sdk"
        buildModel?: never
      }
    | {
        /** An external agent harness (Claude Code, Codex CLI, Cursor, Antigravity, Pi)
         *  owns the whole loop; see harness/. */
        runtime: "harness"
        /** Driver id (claude-code, codex, cursor, antigravity, pi; `fake` in tests). */
        harness: string
        buildModel?: never
      }
  )

function requireEnv(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var ${name}`)
  return v
}

// ---- Zen (inline provider: OpenAI-compatible, API key from .env) ----

/** Zen's live model list from its OpenAI-shaped /models endpoint, enriched with
 *  models.dev metadata (its ids live under the "opencode" provider there). */
async function listZenModels(): Promise<ModelInfo[]> {
  // Zen is optional; discovery must not fail for users who did not configure it.
  if (!zenConfigured()) return []
  const base = requireEnv("ZEN_BASE_URL") // already ends in /v1
  const res = await fetch(`${base}/models`, {
    headers: { Authorization: `Bearer ${requireEnv("ZEN_API_KEY")}` },
  })
  if (!res.ok) throw new Error(`Zen /models returned ${res.status}`)
  const body = (await res.json()) as { data?: Array<{ id?: string }> }
  const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id))
  return enrichModels(ids, ["opencode"])
}

function zenConfigured(): boolean {
  return Boolean(process.env.ZEN_API_KEY && process.env.ZEN_BASE_URL)
}

function zenReady(): boolean {
  return zenConfigured() && Boolean(selectionFor("zen").model || process.env.ZEN_MODEL)
}

function customProvider(def: CustomProvider): ProviderDef {
  const base = def.baseURL.replace(/\/$/, "")
  return {
    id: def.id,
    label: def.label,
    billing: def.billing ?? "metered",
    ready: () => Boolean(AuthStore.getApiKey(def.id)),
    ensureAuth: async () => {
      const key = AuthStore.getApiKey(def.id)
      if (!key) throw new Error(`Missing API key for ${def.id}`)
      let response: Response
      try {
        response = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } })
      } catch (error) {
        throw new Error(`Could not reach ${def.label} models endpoint: ${(error as Error)?.message ?? String(error)}`)
      }
      if (!response.ok) throw new Error(`${def.label} models endpoint returned ${response.status}`)
    },
    listModels: async () => {
      const key = AuthStore.getApiKey(def.id)
      if (!key) return def.defaultModel ? enrichModels([def.defaultModel], []) : []
      try {
        const response = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` } })
        if (!response.ok) throw new Error(`models returned ${response.status}`)
        const body = (await response.json()) as { data?: Array<{ id?: string }> }
        const ids = (body.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id))
        return enrichModels(ids.length ? ids : (def.defaultModel ? [def.defaultModel] : []), [])
      } catch {
        return def.defaultModel ? enrichModels([def.defaultModel], []) : []
      }
    },
    buildModel: (selection) => new ChatOpenAI({
      model: selection.model || def.defaultModel || (() => { throw new Error(`No model configured for ${def.id}`) })(),
      apiKey: keyOrThrow(def.id),
      configuration: { baseURL: base },
      streaming: true,
      ...chatOptionsFor(selection),
    }),
  }
}

function keyOrThrow(id: string): string {
  const key = AuthStore.getApiKey(id)
  if (!key) throw new Error(`Missing API key for ${id}`)
  return key
}

const providers: Record<string, ProviderDef> = {
  telnyx: telnyxProvider,
  zen: {
    id: "zen",
    label: "Zen · OpenAI-compatible (API key)",
    billing: "metered",
    ready: zenReady,
    listModels: listZenModels,
    buildModel: (selection) =>
      new ChatOpenAI({
        model: selection.model || requireEnv("ZEN_MODEL"),
        apiKey: requireEnv("ZEN_API_KEY"),
        configuration: { baseURL: requireEnv("ZEN_BASE_URL") },
        streaming: true,
        ...chatOptionsFor(selection),
      }),
  },
}

/** Register (or replace) a provider. OAuth providers call this at startup. */
export function registerProvider(def: ProviderDef): void {
  providers[def.id] = def
}

export function listProviders(sessionId: string | null = null): ProviderDef[] {
  ensureCustomProviders()
  return Object.values(providers).map(providerAvailability).filter((p) => {
    if (providerScope(p.id) === "incognito" && (!sessionId || !isIncognitoSession(sessionId))) return false
    if (sessionId && isIncognitoSession(sessionId)) return incognitoAllowlistFor(sessionId)?.includes(p.id) ?? false
    return true
  })
}

/** Keep disabled providers visible in settings without treating their saved auth as availability. */
function providerAvailability(provider: ProviderDef): ProviderDef {
  if (isProviderEnabled(provider.id)) return provider
  return { ...provider, ready: () => false, listModels: async () => [],
    ensureAuth: async () => { throw new Error(`Provider ${provider.id} is disabled. Enable it in /settings.`) },
  }
}

/** Look up a single provider by id (undefined if unregistered). */
export function getProvider(id: string): ProviderDef | undefined {
  ensureCustomProviders()
  const provider = providers[id]
  return provider ? providerAvailability(provider) : undefined
}

export function mergeModelCatalog(
  advertised: ModelInfo[],
  customModels: ModelInfo[],
  overlay: ReturnType<typeof modelCatalogFor>,
): ModelInfo[] {
  const hidden = new Set(overlay.hidden ?? [])
  const byId = new Map(advertised.map((model) => [model.id, model]))
  for (const model of customModels) {
    if (byId.has(model.id)) continue
    const record = overlay.added?.[model.id]
    byId.set(model.id, { ...model, custom: true, verified: record?.verified ?? false })
  }
  return [...byId.values()].filter((model) => !hidden.has(model.id))
}

/** List the models a provider can serve (throws if the provider is unknown). */
export async function listModelsFor(id: string, sessionId: string | null = null): Promise<ModelInfo[]> {
  if (!isProviderEnabled(id)) return []
  assertSelectionAllowed(sessionId, { provider: id })
  const all = await listAllKnownModelsFor(id)
  const hidden = new Set(modelCatalogFor(id).hidden ?? [])
  return all.filter((model) => !hidden.has(model.id))
}

/** Complete catalog for configuration UIs, including currently hidden ids. */
export async function listAllKnownModelsFor(id: string): Promise<ModelInfo[]> {
  ensureCustomProviders()
  const p = providers[id]
  if (!p) throw new Error(`unknown provider "${id}"`)
  if (!providerReady(p, providerAuthInfo(p))) return []
  const advertised = await p.listModels()
  const overlay = modelCatalogFor(id)
  const advertisedIds = new Set(advertised.map((model) => model.id))
  const customIds = Object.keys(overlay.added ?? {}).filter((model) => !advertisedIds.has(model))
  const custom = customIds.length ? await enrichModels(customIds, []) : []
  return mergeModelCatalog(advertised, custom, { ...overlay, hidden: [] })
}

// ---- Active provider + per-provider selection (persisted) ----

// Runtime override for the active provider. Falls back to the persisted value,
// then CHUNKY_PROVIDER, then an available provider. Setting it also persists.
let activeOverride: string | undefined

/** The currently selected provider id. */
export function activeProviderId(): string {
  ensureCustomProviders()
  // A choice made explicitly in this process must not be replaced by auth
  // fallback (for example while applying a mode or reconnecting its provider).
  if (activeOverride && providers[activeOverride] && isProviderEnabled(activeOverride)) return activeOverride
  const choices = [persistedProvider(), process.env.CHUNKY_PROVIDER]
    .filter((id): id is string => Boolean(id && providers[id] && isProviderEnabled(id)))
  const connected = (id: string) => providerReady(providers[id]!, providerAuthInfo(providers[id]!))
  const chosen = choices.find(connected)
  if (chosen) return chosen
  const readySubscription = Object.values(providers).find(
    (provider) => provider.id !== "zen" && provider.billing === "subscription" && connected(provider.id),
  )
  if (readySubscription) return readySubscription.id
  const ready = Object.keys(providers).find(connected)
  if (ready) return ready
  // Preserve an enabled choice when offline; discovery remains empty and the
  // picker directs the user to setup. Disabled choices never take precedence.
  return choices[0] ?? Object.keys(providers).find((id) => id !== "zen" && isProviderEnabled(id)) ?? "anthropic"
}

/** Select the active provider for subsequently-built models (persisted). */
export function setActiveProviderId(id: string): void {
  ensureCustomProviders()
  if (!providers[id]) throw new Error(`unknown provider "${id}"`)
  if (!isProviderEnabled(id)) throw new Error(`Provider ${id} is disabled. Enable it in /settings.`)
  activeOverride = id
  setPersistedProvider(id)
}

/** The persisted selection (model + knobs) for a provider. */
export function selectionOf(id: string = activeProviderId()): ModelSelection {
  return selectionFor(id)
}

/** Persist a model + option selection for a provider. */
export function setSelection(id: string, sel: ModelSelection): void {
  ensureCustomProviders()
  if (!providers[id]) throw new Error(`unknown provider "${id}"`)
  setSelectionFor(id, sel)
}

/** Return a frozen, complete selection for a provider's saved model knobs. */
export function selectionForProvider(id: string): AgentSelection {
  ensureCustomProviders()
  if (!providers[id]) throw new Error(`unknown provider "${id}"`)
  return Object.freeze({ provider: id, ...selectionFor(id) })
}

/** Snapshot the active provider and its selection for one agent run. */
export function activeSelection(): AgentSelection {
  return selectionForProvider(activeProviderId())
}

/**
 * Resolve a child selection without looking at the global active provider. A
 * same-provider override inherits its caller's knobs; changing provider starts
 * from that provider's saved selection before applying explicit fields.
 */
export function childSelection(
  parent: AgentSelection,
  override: AgentSelectionOverride | undefined,
): AgentSelection {
  if (!override) return parent

  const provider = override.provider ?? parent.provider
  const base = provider === parent.provider ? parent : selectionForProvider(provider)
  return Object.freeze({
    provider,
    model: override.model ?? base.model,
    effort: override.effort ?? base.effort,
    speed: override.speed ?? base.speed,
  })
}

/**
 * A stable signature of the current active selection. The agent cache keys on
 * this so changing provider OR model OR effort/speed rebuilds the agent, while
 * an unchanged selection reuses it (preserving its live thread state).
 */
export function selectionSignature(selection: AgentSelection = activeSelection()): string {
  return `${selection.provider}::${selection.model ?? ""}::${selection.effort ?? ""}::${selection.speed ?? ""}`
}

/** Build a chat model for one explicit agent selection. */
export function resolveModel(selection: AgentSelection = activeSelection(), sessionId?: string): BaseChatModel {
  assertSelectionAllowed(sessionId ?? null, selection)
  ensureCustomProviders()
  const p = providers[selection.provider]
  if (!p) throw new Error(`unknown provider "${selection.provider}"`)
  if (p.runtime === "harness") {
    throw new Error(`provider "${selection.provider}" is an external agent harness (${p.harness}); run it as its own thread with delegate_task instead of a Chunky child thread`)
  }
  if (p.runtime === "anthropic-sdk") {
    throw new Error(`provider "${selection.provider}" uses the ${p.runtime} agent runtime`)
  }
  const { provider: _provider, ...modelSelection } = selection
  return p.buildModel(modelSelection, sessionId)
}

export function providerRuntime(id: string): NonNullable<ProviderDef["runtime"]> {
  const provider = providers[id]
  if (!provider) throw new Error(`unknown provider "${id}"`)
  return provider.runtime ?? "langchain"
}

// ---- Advisor selection (the always-on side-thread model) ----

/** Resolve the configured advisor selection, or null when it can't run: disabled,
 *  no provider/model chosen, or the provider isn't registered. */
export function effectiveAdvisorConfig(sessionId?: string): AdvisorConfig {
  if (isSolo(sessionId)) return getSoloAdvisor()
  return (sessionId ? Store.agentConfigOf(sessionId)?.advisor : null) ?? getAdvisor()
}

export function resolveAdvisorSelection(sessionId?: string): AgentSelection | null {
  const cfg = effectiveAdvisorConfig(sessionId)
  if (!cfg.enabled || !cfg.provider || !cfg.model || !providers[cfg.provider]) return null
  return Object.freeze({ provider: cfg.provider, model: cfg.model, effort: cfg.effort, speed: undefined })
}

/** The advisor to bind for an `executor`, with the auto-suppress rule: no advisor
 *  when unconfigured, or when it's the SAME model as the executor (advising with
 *  the same model buys nothing). */
export function advisorFor(executor: AgentSelection, sessionId?: string): AgentSelection | null {
  const advisor = resolveAdvisorSelection(sessionId)
  if (!advisor) return null
  if (advisor.provider === executor.provider && advisor.model === executor.model) return null
  return advisor
}

/** Effective reviewer model after applying the active mode's tri-state override. */
export function resolveReviewSelection(sessionId?: string): AgentSelection | null {
  if (isSolo(sessionId)) return null
  const cfg = effectiveReviewConfig(sessionId)
  if (!cfg.enabled || !cfg.provider || !cfg.model || !providers[cfg.provider]) return null
  const selection = Object.freeze({ provider: cfg.provider, model: cfg.model, effort: cfg.effort, speed: undefined })
  try { assertSelectionAllowed(sessionId ?? null, selection) } catch { return null }
  return selection
}

export function effectiveReviewConfig(sessionId?: string): ReviewConfig {
  if (isSolo(sessionId)) return { enabled: false }
  return (sessionId ? Store.agentConfigOf(sessionId)?.review : null) ?? getEffectiveReview()
}

// ---- Sidekick selection (the persistent worker side-thread model) ----

/** Resolve the sidekick seat for one lead `executor`, or null when disabled.
 *  Unlike the advisor there is NO same-model auto-suppress and NO unconfigured
 *  suppress: a sidekick on the lead's own model still buys context isolation
 *  (the hands-on loop stays out of the lead's context), so an unconfigured seat
 *  falls back to the executor's selection. Configure the seat (e.g. a cheaper
 *  model at higher effort) to also buy the cost win. */
/** Global sidekick defaults merged with this session's sparse override. */
export function effectiveSidekickConfig(sessionId?: string): SidekickConfig {
  if (isSolo(sessionId)) return { enabled: false }
  const global = (sessionId ? Store.agentConfigOf(sessionId)?.sidekick : null) ?? getSidekick()
  const override = sessionId ? Store.sidekickOverrideOf(sessionId) : null
  return { ...global, ...override?.config }
}

/** Global named seats merged with this session's sparse patches. */
export function effectiveSidekickSeats(sessionId?: string): Record<string, SidekickSeat> {
  if (isSolo(sessionId)) return {}
  const seats = { ...((sessionId ? Store.agentConfigOf(sessionId)?.sidekickSeats : null) ?? getSidekickSeats()) }
  const patches = sessionId ? Store.sidekickOverrideOf(sessionId)?.seats : undefined
  if (patches) {
    for (const [name, patch] of Object.entries(patches)) {
      // null clears this session's override, leaving the global seat effective.
      if (patch !== null) seats[name] = patch
    }
  }
  return seats
}

export function sidekickFor(executor: AgentSelection, sessionId?: string): AgentSelection | null {
  const cfg = effectiveSidekickConfig(sessionId)
  if (!cfg.enabled) return null
  if (!cfg.provider || !cfg.model || !providers[cfg.provider]) {
    return Object.freeze({ provider: executor.provider, model: executor.model, effort: executor.effort, speed: executor.speed })
  }
  return Object.freeze({ provider: cfg.provider, model: cfg.model, effort: cfg.effort, speed: undefined })
}

/** Configured NAMED seat names (e.g. ["backend", "frontend"]), sorted. Empty
 *  when none are configured or the master switch is off. */
export function listSidekickSeats(sessionId?: string): string[] {
  if (!effectiveSidekickConfig(sessionId).enabled) return []
  const seats = effectiveSidekickSeats(sessionId)
  return Object.keys(seats)
    .filter((name) => {
      const seat = seats[name]
      return seat && providers[seat.provider] != null
    })
    .sort()
}

/** Resolve one NAMED seat to a selection, or null when it doesn't exist (or its
 *  provider isn't registered, or the master switch is off). The DEFAULT seat is
 *  resolved by sidekickFor, not here. */
export function resolveSidekickSeat(name: string, sessionId?: string): AgentSelection | null {
  if (!effectiveSidekickConfig(sessionId).enabled) return null
  const seat = effectiveSidekickSeats(sessionId)[name]
  if (!seat || !providers[seat.provider]) return null
  return Object.freeze({ provider: seat.provider, model: seat.model, effort: seat.effort, speed: seat.speed })
}

// OAuth providers self-register on import. Kept at the bottom so the registry's
// functions/types above are fully initialized before these modules load them.
// (grok/codex import only *types* from this file, so the cycle is erased at runtime.)
import { grokProvider } from "./grok.ts"
import { codexProvider } from "./codex.ts"
import { anthropicProvider } from "./anthropic-sdk.ts"
registerProvider(grokProvider)
registerProvider(codexProvider)
registerProvider(anthropicProvider)
registerProvider(opencodeGoProvider)
import { registerHarnessProviders } from "../harness/registry.ts"
registerHarnessProviders(registerProvider)

// Settings are deliberately consulted on first use, not while this module is
// being evaluated. Tests (and embedders) commonly select CHUNKY_SETTINGS after
// importing the registry, and settings are user-editable between requests.
const BUILT_INS = new Set(["zen", "codex", "grok", "anthropic", "telnyx", "opencode-go", "claude-code", "codex-cli", "cursor", "antigravity", "pi", "fake-harness"])
let loadedCustomSignature = ""
function ensureCustomProviders(): void {
  const custom = loadSettings().customProviders ?? []
  const signature = JSON.stringify(custom)
  if (signature === loadedCustomSignature) return
  loadedCustomSignature = signature
  for (const id of Object.keys(providers)) if (!BUILT_INS.has(id)) delete providers[id]
  for (const def of custom) {
    if (!def?.id || BUILT_INS.has(def.id)) {
      console.warn(`[@chunky/server] skipping custom provider with colliding id: ${def?.id ?? "(missing)"}`)
      continue
    }
    registerProvider(customProvider(def))
  }
}
