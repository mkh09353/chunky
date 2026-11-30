// One root turn of a session whose pinned provider is an external harness.
// Resolves the driver, resumes its native session, binds the orchestration MCP
// endpoint to this session, appends persona + orchestration guidance, and lets
// the driver stream AgentEvents. Called from run.ts' runTurn.
import { homedir } from "node:os"
import type { Emit } from "../event-emitter.ts"
import type { AgentSelection } from "../providers/registry.ts"
import { getProvider } from "../providers/registry.ts"
import { HarnessSessions } from "../orchestration/db.ts"
import { mcpAvailable, mcpServerConfig } from "../orchestration/mcp-http.ts"
import { orchestrationGuide } from "../orchestration/tools.ts"
import { personaForSession, personaPromptBlock } from "../orchestration/personas.ts"
import { loadAttachmentBase64, type AttachmentRef } from "../attachments.ts"
import { HARNESS_DRIVERS, harnessDriver, harnessDriverForProvider } from "./registry.ts"
import { Store } from "../store.ts"
import { formatPortableHandoff } from "../portable-handoff.ts"
import type { UsageDelta } from "@chunky/protocol"
import { askRequest } from "../orchestration/hitl-requests.ts"
import type { HarnessDriver } from "./types.ts"

const LAST_RUNTIME_KEY = "__last_runtime"
const FRESH_CONTEXT = "__fresh_context"
const activeDrivers = new Map<string, { driver: HarnessDriver }>()

export function freshHarnessContext(sessionId: string): void {
  for (const driver of HARNESS_DRIVERS) driver.dispose?.(sessionId)
  HarnessSessions.clear(sessionId)
  HarnessSessions.set(sessionId, LAST_RUNTIME_KEY, FRESH_CONTEXT)
}

export function steerHarness(sessionId: string, text: string): Promise<boolean> {
  return activeDrivers.get(sessionId)?.driver.steer?.(sessionId, text) ?? Promise.resolve(false)
}

export interface HarnessRunInput {
  sessionId: string
  selection: AgentSelection
  prompt: string
  images?: AttachmentRef[]
  workspace: string | null
  emit: Emit
  abort?: AbortController
  onSubmitted?: () => void
}

export function harnessSystemAppend(sessionId: string): string {
  const persona = personaForSession(sessionId)
  return [persona ? personaPromptBlock(persona, sessionId) : "", orchestrationGuide(sessionId)].filter(Boolean).join("\n\n")
}

export async function runHarnessTurn(input: HarnessRunInput): Promise<string> {
  const provider = getProvider(input.selection.provider)
  if (!provider || provider.runtime !== "harness") throw new Error(`provider ${input.selection.provider} is not a harness`)
  const driver = harnessDriverForProvider(provider.id) ?? harnessDriver(provider.harness)
  if (!driver) throw new Error(`no driver for harness ${provider.harness}`)
  const previous = HarnessSessions.get(input.sessionId, driver.id)
  const resumeId = previous?.nativeId ?? null
  // The native session only knows the turns it ran itself. When this harness
  // has no session yet, or another runtime answered since, prefix a bounded
  // handoff of the durable transcript so the conversation carries over.
  const lastRuntime = HarnessSessions.get(input.sessionId, LAST_RUNTIME_KEY)?.nativeId
  let prompt = input.prompt
  if (lastRuntime !== FRESH_CONTEXT && (!resumeId || (lastRuntime && lastRuntime !== driver.id))) {
    const handoff = formatPortableHandoff(Store.recentHistoryWithSeq(input.sessionId, 200), input.prompt)
    if (handoff) prompt = `${handoff}\n\n${input.prompt}`
  }
  const images = input.images?.length
    ? await Promise.all(input.images.map(async (ref) => ({ base64: await loadAttachmentBase64(ref), mediaType: ref.mediaType })))
    : undefined
  const ac = input.abort ?? new AbortController()
  input.onSubmitted?.()
  // Sum the driver's usage reports into one lead ledger row per turn (also
  // what tells the next native turn that a different runtime answered).
  const usage: Required<Omit<UsageDelta, "model">> = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const emit: typeof input.emit = (ev) => {
    if (ev.type === "usage.update" && !("threadId" in ev && ev.threadId)) {
      usage.inputTokens += ev.usage.inputTokens ?? 0
      usage.outputTokens += ev.usage.outputTokens ?? 0
      usage.reasoningTokens += ev.usage.reasoningTokens ?? 0
      usage.cacheReadTokens += ev.usage.cacheReadTokens ?? 0
      usage.cacheWriteTokens += ev.usage.cacheWriteTokens ?? 0
    }
    input.emit(ev)
  }
  // runAgent registers the same ThreadManager for native and harness turns.
  // Claude Code defers MCP tools itself; other drivers get the smaller list.
  const exposure = driver.id === "claude-code" ? "full" : "deferred"
  HarnessSessions.set(input.sessionId, LAST_RUNTIME_KEY, driver.id)
  const active = { driver }
  activeDrivers.set(input.sessionId, active)
  try {
    return await runDriver()
  } finally {
    if (activeDrivers.get(input.sessionId) === active) activeDrivers.delete(input.sessionId)
    Store.logUsage({
      sessionId: input.sessionId, role: "lead", provider: input.selection.provider,
      model: input.selection.model || `${driver.id}-default`, effort: input.selection.effort ?? null, ...usage,
    })
  }

  async function runDriver(): Promise<string> {
  const result = await driver!.runTurn({
    sessionId: input.sessionId,
    resumeId,
    prompt,
    ...(images ? { images } : {}),
    workspace: input.workspace ?? homedir(),
    selection: input.selection,
    systemAppend: harnessSystemAppend(input.sessionId),
    mcp: mcpAvailable() ? mcpServerConfig(input.sessionId, driver!.id, exposure) : null,
    emit,
    signal: ac.signal,
    ask: (request, signal, validate) => askRequest(
      input.sessionId, request, signal ? AbortSignal.any([ac.signal, signal]) : ac.signal, validate,
    ),
  })
  if (result.nativeSessionId) {
    HarnessSessions.set(input.sessionId, driver!.id, result.nativeSessionId, input.selection.model ?? null)
    input.emit({ type: "harness.session", sessionId: input.sessionId, harness: driver!.id, nativeSessionId: result.nativeSessionId, ...(input.selection.model ? { model: input.selection.model } : {}) })
  }
  return result.finalText
  }
}
