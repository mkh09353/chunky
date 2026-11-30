// External agent harnesses. A harness owns the whole agent loop (its own tools,
// system prompt, sandbox and session storage); Chunky owns the session, the
// transcript, and orchestration. Each driver translates one turn of its native
// protocol into Chunky AgentEvents.
import type { HarnessCapabilities, HarnessId, HarnessInfo, PendingRequest, RequestAnswers } from "@chunky/protocol"
import type { Emit } from "../event-emitter.ts"
import type { AgentSelection } from "../providers/registry.ts"
import type { ModelInfo } from "../providers/models-catalog.ts"

export type ExternalHarnessId = Exclude<HarnessId, "chunky">

export interface HarnessImage { base64: string; mediaType: string }

export interface HarnessTurnRequest {
  /** Chunky session id (stable key for native-session resume). */
  sessionId: string
  /** Native session/thread id from a previous turn, when resuming. */
  resumeId: string | null
  prompt: string
  images?: HarnessImage[]
  /** Absolute workspace (cwd). Always set; repo-less sessions get $HOME. */
  workspace: string
  selection: AgentSelection
  /** Persona block + orchestration guide, appended to the harness's own prompt. */
  systemAppend: string
  /** Chunky's orchestration MCP endpoint, bound to this session. Null when unavailable. */
  mcp: { url: string; token: string; headers: Record<string, string> } | null
  emit: Emit
  signal: AbortSignal
  ask?: (
    input: Pick<PendingRequest, "kind" | "title" | "questions">,
    signal?: AbortSignal,
    validate?: (answers: RequestAnswers) => void,
  ) => Promise<Pick<PendingRequest, "status" | "answers">>
}

export interface HarnessTurnResult {
  /** Native id to resume with next turn (persisted by the caller). */
  nativeSessionId?: string
  finalText: string
}

export interface HarnessDetection {
  installed: boolean
  binaryPath?: string
  version?: string
  auth: HarnessInfo["auth"]
  detail?: string
}

export interface HarnessDriver {
  id: ExternalHarnessId
  providerId: string
  label: string
  installHint: string
  /** Executable names, for a synchronous "is it installed" guess before detect() finishes. */
  binaryNames?: string[]
  capabilities: HarnessCapabilities
  /** Probe binary + sign-in. Cheap enough to call on every provider list (cached by the registry). */
  detect(): Promise<HarnessDetection>
  listModels(): Promise<ModelInfo[]>
  runTurn(req: HarnessTurnRequest): Promise<HarnessTurnResult>
  steer?(sessionId: string, text: string): Promise<boolean>
  /** Drop any long-lived process held for this session. */
  dispose?(sessionId: string): void
  /** Stop everything (server shutdown). */
  shutdown?(): void
}
