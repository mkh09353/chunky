// Chunky CLI server: Bun.serve HTTP + SSE. Model via the provider registry;
// sessions + event history persisted to sqlite so reconnecting resumes.
try { process.title = "chunky-server" } catch {} // Helps ps/top on platforms that honor it; the app launcher symlink handles macOS Activity Monitor.
import { randomUUID } from "node:crypto"
import { detachThreadForSteer } from "./thread-context.ts"
import { steerAtBoundary } from "./steer.ts"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons"
import {
  DEFAULT_PORT,
  ROUTES,
  sse,
  sseFrame,
  decodeSessionEventCursor,
  decodeSessionHistoryPageCursor,
  encodeSessionEventCursor,
  encodeSessionHistoryPageCursor,
  type AgentEvent,
  type SessionEventStreamFrame,
  type SessionHistoryResponse,
  type CacheStatusResponse,
  type GoalRequest,
  type SendBlockedResponse,
  type ShipRequest,
  type RewindRequest,
  type ForkRequest,
  type ForkResponse,
  type AppBrowserAnnounce,
  type AppBrowserEndpoint,
  type AppBrowserResponse,
  type AppZooAnnounce,
  type AppZooResponse,
  type AuthTestResult,
  type AuthLogoutResult,
  type ProviderAuthStatusResponse,
  type ProviderListRow,
  type ProvidersListResponse,
  type ProviderKeyRequest,
  type ProviderKeyResponse,
  type McpServersResponse,
  type RelayBeginPairingResponse,
  type RelayPollPairingResponse,
  type RelayStatusResponse,
  type SessionSummary,
  type ShellSessionsResponse,
  type SessionDelta,
  type ServerInfoResponse,
  type CompactRequest,
  type PromoteQueueRequest,
  type PromoteQueueResult,
  type PrActionRequest,
  type UpdatePrReviewsConfigRequest,
  type PrReviewsConfig,
  type SessionAgentConfigResponse,
  type StopDelegateRequest,
  type StopDelegateResponse,
  type UsageSeriesResponse,
  type UsageBreakdownResponse,
  type SessionCacheMetrics,
  type ResourceUsageResponse,
  type ProviderQuotasResponse,
  type EvalsResponse,
  type OnboardingApplyResponse,
} from "@chunky/protocol"
import {
  deleteEvalCandidate,
  evalsResponse,
  EvalRecorderError,
  getEvalCandidateDetail,
  listEvalCandidates,
  promoteEvalCandidate,
  readEvalTranscript,
} from "./eval-recorder.ts"
import { listEvalReplays, startEvalReplay } from "./eval-replay.ts"
import { effectiveSessionSelection, runAgent, type InputImage, type InterjectionBoundary } from "./run.ts"
import { createMessageCoalescer } from "./message-coalescer.ts"
import { rehydrateSession, sweepArchives } from "./session-archive.ts"
import { saveAttachment } from "./attachments.ts"
import { shipHandoffPrompt } from "./tools/ship.ts"
import { getDelegateStatuses } from "./tools/get-delegate-status.ts"
import { Store } from "./store.ts"
import { subscribeSessionChanges } from "./session-changes.ts"
import { markSessionIncognito, validateIncognitoMode } from "./incognito.ts"
import { restoreSnapshot, snapshotWorkspace, snapshotWorkspaceAsync } from "./shadow-git.ts"
import { createForkWorktree, removeForkWorktree } from "./worktree-fork.ts"
import { anchorLatestCheckpoint, cloneThreadAtCheckpoint, rewindCheckpoints } from "./bun-sqlite-saver.ts"
import { DEFAULT_MAX_TURNS, firstLine, goalKickoffPrompt, toSnapshot, type Goal } from "./goal.ts"
import { invalidateAgent } from "./agent.ts"
import {
  activeProviderId,
  activeSelection,
  getProvider,
  listAllKnownModelsFor,
  listModelsFor,
  listProviders,
  providerAuthInfo,
  providerReady,
  resolveAdvisorSelection,
  isSolo,
  resolveReviewSelection,
  effectiveAdvisorConfig,
  effectiveReviewConfig,
  effectiveSidekickConfig,
  effectiveSidekickSeats,
  selectionOf,
  setActiveProviderId,
  setSelection,
  type Effort,
  type Speed,
} from "./providers/registry.ts"
import { AuthStore } from "./providers/auth-store.ts"
import { ensureAnthropicAuth } from "./providers/anthropic-sdk.ts"
import { submitProviderKey } from "./provider-key-requests.ts"
import { providerQuotas } from "./provider-quotas.ts"
import { requestCompaction } from "./compaction.ts"
import { isMcpAuthorized, mcpConfig, startMcpAuthorization } from "./mcp-auth.ts"
import { checkForUpdate, currentVersion, installedVersion, persistCheck, readPersistedCheck } from "./update/updater.ts"
import { checkInstalledVersion, onStaleRuntime } from "./staleRuntime.ts"
import { applyOnboardingMode, onboardingResponse, suggestedModes, ensureDefaultModes, saveCustomProvider, ModeProvidersNotReadyError } from "./onboarding.ts"
import { fetchTelnyxModels } from "./providers/telnyx.ts"
import {
  currentModeSpec,
  deleteMode,
  getAdvisor,
  getSolo,
  getSoloAdvisor,
  getEffectiveReview,
  getReview,
  getCacheGuardTokens,
  getEvalsMode,
  getMode,
  getOnboardedAt,
  loadSettings,
  getServerToken,
  getSidekick,
  getSidekickSeats,
  isProviderEnabled,
  setProviderEnabled,
  isEffort,
  isValidSeatName,
  listModes,
  resetSidekickSeat,
  saveMode,
  setActiveMode,
  saveCustomProviders,
  setAdvisor,
  setSolo,
  setSoloAdvisor,
  setReview,
  setCacheGuardTokens,
  setEvalsMode,
  setSidekick,
  setSidekickSeat,
  setSidekickSeats,
  setOnboardedAt,
  setWorkflowTargetOverride,
  agentsMdEnabled,
  setAgentsMdEnabled,
  type AdvisorConfig,
  type SoloAdvisorConfig,
  type ReviewConfig,
  type ModeSpec,
  type SidekickConfig,
} from "./settings.ts"
import { availableWorkflowTargets } from "./workflow/router.ts"
import { discoverSkills, loadSkill } from "./skills.ts"
import { saveDisabledSkills, getSkillBinding as importedSkillBinding } from "./settings.ts"
import { drainQueue, installSessionBus } from "./session-bus.ts"
import { serveArtifactView } from "./orchestration/features/preview-artifacts.ts"
import { handleMcpRequest, setMcpBaseUrl } from "./orchestration/mcp-http.ts"
import { handleOrchestrationRoute, installOrchestrationNotifier, orchestrationFields } from "./orchestration/routes.ts"
import { reconcileOrphanedRequests } from "./orchestration/hitl-requests.ts"
import { installHitlDelivery, mutateQueue, promoteQueuedPrompt, type HitlMessage } from "./orchestration/hitl-delivery.ts"
import { steerHarness } from "./harness/run.ts"
import { cancelTask, reconcileOrphanedTasks, trackResumedTask } from "./orchestration/tasks.ts"
import { Tasks } from "./orchestration/db.ts"
import { cancelUsageHold, listUsageHolds, startUsageHoldRecovery, stopUsageHoldRecovery, usageHoldFor } from "./usage-holds.ts"
import { cancelSecretRequests } from "./secret-requests.ts"
import { rearmSecretFileExpiry } from "./secret-store.ts"
import { startPersonaScheduler, stopPersonaScheduler } from "./orchestration/personas.ts"
import { noteOrganizationEvent, noteThreadActivity, startSnoozeScheduler, stopSnoozeScheduler } from "./orchestration/thread-organization.ts"
import { startScheduleScheduler, stopScheduleScheduler } from "./orchestration/scheduled-tasks.ts"
import { handleScheduledWebhook } from "./orchestration/features/lifecycle.ts"
import { indexSession } from "./orchestration/search.ts"
import { harnessDriverForProvider, harnessInfo, shutdownHarnesses } from "./harness/registry.ts"
import { InterjectionBuffer, PromptQueue, formatInterjection } from "./prompt-queue.ts"
import { cacheColdPayload, checkCacheCold, exceedsGuard } from "./cache-watch.ts"
import { getFinder } from "./fff.ts"
import { resolveFileSearchWorkspace } from "./file-search.ts"
import {
  activeRepo,
  addRepo,
  listRepos,
  removeRepo,
  repoId,
  repoById,
  selectRepo,
} from "./repos.ts"
import { loadRelayConfig } from "./relay/config.ts"
import { RelayPairing, relayStatus } from "./relay/pairing.ts"
import { startUplink } from "./relay/uplink.ts"
import { getModelAvailability, manageModelCatalog, setModelAvailability, type ModelCatalogAction } from "./model-catalog.ts"
import { assertSelectionAllowed, isIncognitoSession, incognitoAllowlistFor, providerScope } from "./incognito.ts"
import { manageSkillRepos, seedDefaultSkillRepos, type SkillRepoMutationAction } from "./skill-repos.ts"
import { resetTasks, liveTaskCounts, liveTaskTotals } from "./tasks.ts"
import { hasRunningDetachedSpawns, resetDetachedSpawns } from "./detached-spawns.ts"
import { hasLiveThreadDelegates, liveDelegateCount, stopDelegate } from "./threads.ts"
import { startResourceWatch, stopResourceWatch, buildResourceUsageResponse, RESOURCE_SAMPLE_INTERVAL_MS } from "./resource-watch.ts"
import { installBackgroundDispatcher, type DetachedWakeProvenance } from "./background-dispatch.ts"
import { currentSessionPorts, installPortEmitter } from "./ports.ts"
import { databaseErrorMessage } from "./sqlite.ts"
import { dreamRepoMemory, memoryRepoKey } from "./memory.ts"
import { autoTitleSession } from "./auto-title.ts"
import {
  canonicalWorkspace,
  removeDiscoveryRecordIfOwned,
  startOwnershipPoller,
  SERVER_IDENTITY_PATH,
  SERVER_LEASES_PATH,
  ServerLeaseTracker,
} from "./launcher-discovery.ts"
import { DRAIN_POLL_MS, DRAIN_REFUSAL, DRAIN_TIMEOUT_MS, DrainCoordinator, drainStep } from "./drain.ts"
import { LAUNCH_WORKSPACE } from "./workspace.ts"
import { getAppBrowserEndpoint, setAppBrowserEndpoint } from "./app-browser.ts"
import { hasAppZoo, setAppZooEndpoint } from "./app-zoo.ts"
import { currentPrReviews, currentGithubOrgs, pollPrReviews, startPrReviewsPoller } from "./github-prs.ts"
import { getGithubConfig, setGithubConfig, githubConfigResponse } from "./settings.ts"
import { joinPrLinks, startPrAction, getPrLink } from "./pr-actions.ts"
import { repoWorkspaceSet, sessionGitFields, worktreeResolver, type SessionGitLookup } from "./worktrees.ts"
import { REPLAY_BUDGET, replayExceedsBudget } from "./replay-budget.ts"

type LegacySubscriber = { mode: "legacy"; controller: ReadableStreamDefaultController<Uint8Array> }
type V2Subscriber = {
  mode: "v2"
  // Null only while the subscriber is registered but its ReadableStream has
  // not started yet; `buffering` is true for that whole window, so nothing
  // touches the controller before it exists.
  controller: ReadableStreamDefaultController<Uint8Array> | null
  buffering: boolean
  buffer: SessionEventStreamFrame[]
}
/** Rows read per sqlite page while replaying a v2 stream; bounds the memory a
 * replay of any length can hold at once. */
const REPLAY_PAGE_ROWS = 200
type Subscriber = LegacySubscriber | V2Subscriber

// In-memory fan-out only. Durable history lives in the Store, so this is just
// the set of currently-connected SSE clients per session. V2 subscribers enter
// buffering mode before their replay snapshot is captured, making replay/live
// handoff race-free without changing the legacy stream.
const live = new Map<string, Set<Subscriber>>()
// AbortController for each session's in-flight turn, so /interrupt can cancel it.
const running = new Map<string, AbortController>()
const requestSignals = new Map<string, AbortSignal>()
// The in-flight turn's completion promise, so a steer can abort the current turn
// and WAIT for it to fully tear down before starting the superseding one — that
// ordering (old idle → message.user → new running) keeps the stream flicker-free.
const runDone = new Map<string, Promise<boolean>>()
const promptQueues = new Map<string, PromptQueue>()
const interjections = new Map<string, InterjectionBuffer>()
const queueBusy = new Set<string>()
// Bus delivery emits its user event before it asks the bus to dispatch. Keep
// that root-turn identity across the two callbacks.
const busTurns = new Map<string, number[]>()
const encoder = new TextEncoder()
const dreamTimers = new Map<string, ReturnType<typeof setTimeout>>()
const DREAM_IDLE_MS = 10 * 60_000
const ARCHIVE_SWEEP_MS = 24 * 60 * 60_000
const ARCHIVE_BOOT_SWEEP_DELAY_MS = 60_000
const REQUEST_LOG_ENABLED = process.env.CHUNKY_REQUEST_LOG === "1"

let shuttingDown = false
const relayPairing = new RelayPairing()
let relayUplink: ReturnType<typeof startUplink> | undefined

function scheduleDream(sessionId: string): void {
  if (isIncognitoSession(sessionId)) return
  const workspace = Store.workspaceOf(sessionId)
  if (!workspace) return
  const key = memoryRepoKey(workspace)
  const old = dreamTimers.get(key)
  if (old) clearTimeout(old)
  dreamTimers.set(key, setTimeout(() => {
    dreamTimers.delete(key)
    if (isIncognitoSession(sessionId) || [...running.keys()].some((id) => {
      const other = Store.workspaceOf(id)
      return other && memoryRepoKey(other) === key
    })) return
    void dreamRepoMemory(workspace, effectiveSessionSelection(sessionId), sessionId)
  }, DREAM_IDLE_MS))
}

/** The desktop app's built-in browser pane (CDP endpoint), as announced over
 *  POST ROUTES.appBrowser. Null until an app checks in. Process-local by
 *  design — see the route handler for why this isn't persisted. */
const testParentPid = Number(process.env.CHUNKY_TEST_PARENT_PID)
export async function shutdownServer(signal: NodeJS.Signals): Promise<never> {
  if (shuttingDown) return new Promise(() => {})
  shuttingDown = true
  await resetDetachedSpawns()
  await resetTasks()
  process.removeAllListeners(signal)
  process.kill(process.pid, signal)
  process.exit(128 + (signal === "SIGINT" ? 2 : 15))
  throw new Error("unreachable")
}

process.once("SIGTERM", () => { void shutdownServer("SIGTERM") })
process.once("SIGINT", () => { void shutdownServer("SIGINT") })

if (Number.isInteger(testParentPid) && testParentPid > 1) {
  const parentWatch = setInterval(() => {
    try { process.kill(testParentPid, 0) } catch { void shutdownServer("SIGTERM") }
  }, 1_000)
  parentWatch.unref()
}

function subscribers(sessionId: string): Set<Subscriber> {
  let set = live.get(sessionId)
  if (!set) {
    set = new Set()
    live.set(sessionId, set)
  }
  return set
}

function removeSubscriber(sessionId: string, subscriber: Subscriber): void {
  const set = live.get(sessionId)
  if (!set) return
  set.delete(subscriber)
  if (set.size === 0) live.delete(sessionId)
}

function hasLiveSubscribers(): boolean {
  for (const set of live.values()) if (set.size > 0) return true
  return false
}

function enqueueV2(sessionId: string, subscriber: V2Subscriber, frame: SessionEventStreamFrame): void {
  if (subscriber.buffering) {
    subscriber.buffer.push(frame)
    return
  }
  try {
    if (!subscriber.controller) throw new Error("v2 subscriber has no stream")
    subscriber.controller.enqueue(encoder.encode(sseFrame(frame)))
  } catch {
    removeSubscriber(sessionId, subscriber)
  }
}

function emitPersistedToV2(sessionId: string, event: AgentEvent, seq: number): void {
  const set = live.get(sessionId)
  if (!set) return
  const generation = Store.historyGeneration(sessionId)
  const frame: SessionEventStreamFrame = {
    kind: "event",
    seq,
    cursor: { generation, nextSeq: seq + 1 },
    event,
  }
  for (const subscriber of set) if (subscriber.mode === "v2") enqueueV2(sessionId, subscriber, frame)
}

const coalescePersistedMessage = createMessageCoalescer(
  (sessionId, event) => Store.appendEvent(sessionId, event),
  emitPersistedToV2,
)

const liveOnlyEvent = (ev: AgentEvent): boolean =>
  ev.type === "message.delta" || ev.type === "tool.progress" || ev.type === "session.rewound" ||
  ev.type === "background.changed" || ev.type === "ports.changed" || ev.type === "context.compaction_failed"

/** Persist canonical history events, while preserving the raw legacy fan-out. */
function emitTo(sessionId: string, ev: AgentEvent): void {
  const persist = ev.type !== "tool.progress" && ev.type !== "session.rewound" && ev.type !== "background.changed" && ev.type !== "ports.changed" && ev.type !== "context.compaction_failed"
  if (persist) coalescePersistedMessage(sessionId, ev)
  noteOrganizationEvent(sessionId, ev)
  if (ev.type === "usage.hold" || ev.type === "usage.resumed" || ev.type === "usage.hold_cancelled") notifyShellSessionChanged(sessionId)
  const set = live.get(sessionId)
  if (!set) return
  const legacyFrame = encoder.encode(sse(ev))
  for (const subscriber of set) {
    try {
      if (subscriber.mode === "legacy") subscriber.controller.enqueue(legacyFrame)
      else if (liveOnlyEvent(ev)) {
        // Raw message.delta tokens stay responsive as live frames. The coalescer
        // later publishes the canonical persisted delta as an event frame; v2
        // clients use a durable shadow projection to deduplicate the two views.
        enqueueV2(sessionId, subscriber, { kind: "live", event: ev })
      }
    } catch {
      removeSubscriber(sessionId, subscriber)
    }
  }
}

/** Root run OR any live delegate — the same rule the per-repo list route uses,
 *  so shell rows and /api/sessions can never disagree about a session. */
function sessionBusy(sessionId: string): boolean {
  return running.has(sessionId) || hasLiveThreadDelegates(sessionId) || hasRunningDetachedSpawns(sessionId) || usageHoldFor(sessionId) !== null
}

/** Store + registry reads behind the repo/branch/worktree summary fields. The
 *  registry is the ONLY authority for repo identity: a path that is not a
 *  registered repository simply reports no `repoId`. */
const sessionGitLookup: SessionGitLookup = {
  workspaceMetadataOf: (sessionId) => Store.workspaceMetadataOf(sessionId),
  workspaceOf: (sessionId) => Store.workspaceOf(sessionId),
  repoIdForPath: (path) => {
    // canonicalWorkspace (resolve + realpath, never throws) so a symlinked repo
    // path and the path git reports still identify the same registered repo.
    const target = canonicalWorkspace(path)
    return listRepos().repos.find((repo) => canonicalWorkspace(repo.path) === target)?.id ?? null
  },
}

/** Which repository/branch/worktree a session row belongs to. Cached per
 *  workspace (see worktrees.ts): this runs for every row of every 250ms session
 *  delta, so it must never cost a subprocess per row. Absent fields are normal
 *  and mean "client renders flat". */
function gitFieldsFor(session: SessionSummary): SessionSummary {
  return { ...session, ...(session.repositoryScope === "none" ? {} : sessionGitFields(session.sessionId, session.workspace ?? "", sessionGitLookup)), ...orchestrationFields(session.sessionId) }
}

/** The mobile shell intentionally contains only the public SessionSummary fields.
 *  `busy` is one of them: without it a client cannot tell a session whose root
 *  run stopped but whose sidekick is still working from a settled one, and would
 *  have to confirm every such row with an extra poll. */
function shellSummary(sessionId: string): SessionSummary | null {
  // Live rows only: a session that was just archived resolves to null here and
  // is emitted as a `remove` by the stream; a rehydrated one comes back as upsert.
  const session = Store.liveSummary(sessionId)
  return session && gitFieldsFor({
    ...session,
    attached: (live.get(sessionId)?.size ?? 0) > 0,
    running: running.has(sessionId),
    busy: sessionBusy(sessionId),
    incognito: isIncognitoSession(sessionId),
  })
}

/** `includeArchived` keeps the mobile shell list unchanged; the stream snapshot
 *  passes false so cold sessions never enter the cross-repository feed. */
function shellSessions(includeArchived = true): SessionSummary[] {
  return (includeArchived ? Store.listShell() : Store.listShellLive()).map((session) => gitFieldsFor({
    ...session,
    attached: (live.get(session.sessionId)?.size ?? 0) > 0,
    running: running.has(session.sessionId),
    busy: sessionBusy(session.sessionId),
    incognito: isIncognitoSession(session.sessionId),
  }))
}

/** Session changes are emitted by Store; the stream subscriber supplies the fan-out. */
function notifyShellSessionChanged(sessionId: string): void {
  // The Store listener below is process-local, so running transitions use the same path.
  shellChangeListeners.forEach((listener) => listener(sessionId))
}

type ShellChangeListener = (sessionId: string) => void
const shellChangeListeners = new Set<ShellChangeListener>()
subscribeSessionChanges((sessionId) => notifyShellSessionChanged(sessionId))
// Git never runs on the request path (worktrees.ts): a row whose workspace has
// not been resolved yet is emitted flat. When the background resolve lands
// with a different answer, re-emit every live row in that workspace or in any
// worktree of its repository, so the stream's next debounce carries the git
// fields instead of the client waiting for its next poll.
worktreeResolver.onResolved = (workspacePath) => {
  const covered = new Set(worktreeResolver.worktreePathsFor(workspacePath))
  for (const session of Store.listShellLive()) {
    if (session.workspace && covered.has(session.workspace)) notifyShellSessionChanged(session.sessionId)
  }
}

/** Push an event only to currently attached clients of one session. It is
 * deliberately never persisted, so reconnect/replay cannot repeat UI actions. */
function emitLiveTo(sessionId: string, ev: AgentEvent): void {
  const set = live.get(sessionId)
  if (!set) return
  const legacyFrame = encoder.encode(sse(ev))
  for (const subscriber of set) {
    try {
      if (subscriber.mode === "legacy") subscriber.controller.enqueue(legacyFrame)
      else enqueueV2(sessionId, subscriber, { kind: "live", event: ev })
    } catch {
      removeSubscriber(sessionId, subscriber)
    }
  }
}

/** Push a server-wide configuration change to every currently attached session.
 * It intentionally is not persisted into individual session histories. */
function broadcastLive(ev: AgentEvent): void {
  const legacyFrame = encoder.encode(sse(ev))
  for (const [sessionId, set] of live) {
    for (const subscriber of set) {
      try {
        if (subscriber.mode === "legacy") subscriber.controller.enqueue(legacyFrame)
        else enqueueV2(sessionId, subscriber, { kind: "live", event: ev })
      } catch {
        removeSubscriber(sessionId, subscriber)
      }
    }
  }
}

/** Reconcile status markers left behind when the process died during a run.
 * The run registry is deliberately in-memory, so a persisted `running` marker
 * is stale whenever this process has no live run for the session.  `history`,
 * when supplied, is also updated so an attach can replay the corrective events
 * without reading the (potentially large) transcript. */
function reconcileStaleRun(sessionId: string): void {
  if (running.has(sessionId)) return

  let rootStatus: "idle" | "running" | undefined
  const threadStatus = new Map<string, { status: "idle" | "running" | "cancelled"; title?: string }>()
  for (const ev of Store.statusEvents(sessionId)) {
    if (ev.type === "session.status") {
      rootStatus = ev.status
    } else if (ev.type === "thread.spawn") {
      // A spawn is itself the start marker for child threads.  This also covers
      // older histories (and sidekick handoffs) that have no thread.status yet.
      threadStatus.set(ev.threadId, { status: "running", title: ev.title })
    } else if (ev.type === "thread.status") {
      const current = threadStatus.get(ev.threadId)
      threadStatus.set(ev.threadId, { status: ev.status, title: ev.title ?? current?.title })
    }
  }

  // Check immediately before each append as well as at entry.  These operations
  // are synchronous today, but this preserves the invariant if the persistence
  // path or run dispatching changes later.
  if (rootStatus === "running" && !running.has(sessionId)) {
    const correction: AgentEvent = { type: "session.status", sessionId, status: "idle" }
    emitTo(sessionId, correction)
  }
  for (const [threadId, state] of threadStatus) {
    if (state.status !== "running" || running.has(sessionId)) continue
    const correction: AgentEvent = {
      type: "thread.status",
      threadId,
      status: "idle",
      ...(state.title ? { title: state.title } : {}),
    }
    emitTo(sessionId, correction)
  }
}

/** Start an agent run for `text` WITHOUT touching any in-flight turn, tracking
 *  the AbortController so /interrupt can cancel it. Resolves when the run fully
 *  completes (the session bus awaits this for wait_for_reply). When the run
 *  ends, any messages other sessions queued behind it are delivered. */
function startRun(
  sessionId: string,
  text: string,
  images?: InputImage[],
  options?: { suppressCacheWarning?: boolean; wakeProvenance?: DetachedWakeProvenance; outputId?: string },
  turn?: number,
): Promise<boolean> {
  const workspace = Store.workspaceOf(sessionId)
  if (workspace) {
    const key = memoryRepoKey(workspace)
    const timer = dreamTimers.get(key)
    if (timer) { clearTimeout(timer); dreamTimers.delete(key) }
  }
  const ac = new AbortController()
  const requestLifetime = new AbortController()
  running.set(sessionId, ac)
  noteThreadActivity(sessionId, "activity")
  requestSignals.set(sessionId, AbortSignal.any([ac.signal, requestLifetime.signal]))
  notifyShellSessionChanged(sessionId)
  let failed = false
  const done = runAgent(sessionId, text, (ev) => {
    if (ev.type === "error" && !ev.threadId) failed = true
    emitTo(sessionId, ev)
  }, images, ac, {
    ...options,
    turnIndex: turn,
    onToolBoundary: (): InterjectionBoundary | undefined => {
      const notes = drainInterjections(sessionId)
      return notes.length ? {
        prompts: notes.map((note) => note.from ? note.prompt ?? note.text : formatInterjection(note.prompt ?? note.text)),
        texts: notes.map((note) => note.text),
        images: notes.map((note) => note.images),
      } : undefined
    },
  })
    .then(() => !failed && !ac.signal.aborted)
    .catch((err) => {
      emitTo(sessionId, { type: "error", message: databaseErrorMessage(err) })
      emitTo(sessionId, { type: "session.status", sessionId, status: "idle" })
      return false
    })
    .finally(() => {
      if (turn != null) Store.completeTurn(sessionId, turn, anchorLatestCheckpoint(sessionId, turn))
      if (turn === 1 || turn === 2) void autoTitleSession(sessionId, turn, (ev) => emitTo(sessionId, ev))
      requestLifetime.abort()
      if (running.get(sessionId) === ac) {
        cancelSecretRequests(sessionId)
        running.delete(sessionId)
        noteThreadActivity(sessionId, "finish")
        requestSignals.delete(sessionId)
        notifyShellSessionChanged(sessionId)
      }
      if (runDone.get(sessionId) === done) runDone.delete(sessionId)
      scheduleDream(sessionId)
      try { indexSession(sessionId) } catch { /* search index is best effort */ }
      drainQueue(sessionId)
      queueBusy.delete(sessionId)
      const leftovers = drainInterjections(sessionId)
      if (leftovers.length) {
        const queue = promptQueues.get(sessionId) ?? new PromptQueue()
        for (const note of leftovers) {
          try { queue.enqueue({ prompt: note.from ? note.prompt ?? note.text : formatInterjection(note.prompt ?? note.text), shown: note.text, from: note.from, images: note.images, kind: "interject" }) }
          catch { emitTo(sessionId, { type: "error", message: "interjection queue is full; message discarded" }); break }
        }
        promptQueues.set(sessionId, queue)
      }
      drainPromptQueue(sessionId)
    })
  runDone.set(sessionId, done)
  return done
}

function drainInterjections(sessionId: string) {
  const buffer = interjections.get(sessionId)
  if (!buffer) return []
  const notes = buffer.drainAll()
  interjections.delete(sessionId)
  return notes
}

function drainPromptQueue(sessionId: string): void {
  if (running.has(sessionId)) return
  const queue = promptQueues.get(sessionId)
  const next = usageHoldFor(sessionId) ? undefined : queue?.shift()
  emitTo(sessionId, { type: "queue.changed", sessionId, entries: queue?.snapshot() ?? [], running: false })
  if (!next) return
  queueBusy.add(sessionId)
  startQueuedPrompt(sessionId, next)
}

/** Abort any in-flight turn for a session, then start a fresh agent run.
 *  Shared by the message route and the goal set/resume routes (a goal kickoff
 *  is just a run whose prompt the server supplies). */
function dispatchRun(
  sessionId: string,
  text: string,
  images?: InputImage[],
  options?: { suppressCacheWarning?: boolean },
  turn?: number,
): void {
  running.get(sessionId)?.abort()
  cancelSecretRequests(sessionId)
  void startRun(sessionId, text, images, options, turn)
}

/** Submit an already-prepared message through the same delivery semantics as
 * POST /messages. Queue promotion calls this after synchronously claiming its
 * entry, so the queue drainer cannot execute the text a second time. */
async function deliverMessage(
  req: Request,
  sessionId: string,
  text: string,
  visibleText: string,
  images: InputImage[] | undefined,
  delivery: "auto" | "queue" | "interject" | "steer",
  force: boolean,
): Promise<Response> {
  if ((delivery === "interject" || delivery === "steer") &&
      await trySteer(sessionId, { prompt: text, shown: visibleText, images }, delivery)) {
    return new Response(null, { status: 202, headers: corsHeaders(req) })
  }

  if (!force && delivery !== "steer") {
    const model = effectiveSessionSelection(sessionId).model
    const guardTokens = getCacheGuardTokens()
    const cold = model ? checkCacheCold(sessionId, model, Date.now()) : undefined
    if (guardTokens != null && exceedsGuard(cold, guardTokens)) {
      return json({ blocked: "cache-cold", warning: cacheColdPayload(cold), guardTokens } satisfies SendBlockedResponse, 409)
    }
  }
  const retiring = refuseWhileRetiring(req)
  if (retiring) return retiring
  if (visibleText) Store.setTitleIfDefault(sessionId, visibleText)

  if (running.has(sessionId) || queueBusy.has(sessionId) || usageHoldFor(sessionId)) {
    const queue = promptQueues.get(sessionId) ?? new PromptQueue()
    try { queue.enqueue({ prompt: text, shown: visibleText, images, kind: "prompt" }) }
    catch { return json({ error: "prompt queue is full" }, 429) }
    promptQueues.set(sessionId, queue)
    emitTo(sessionId, { type: "queue.changed", sessionId, entries: queue.snapshot(), running: running.has(sessionId) })
    return new Response(null, { status: 202, headers: corsHeaders(req) })
  }

  const turn = visibleText ? beginUserTurn(sessionId, visibleText) : undefined
  if (visibleText || images?.length) {
    emitTo(sessionId, {
      type: "message.user",
      text: visibleText,
      ...(images?.length ? { imageCount: images.length } : {}),
    })
  }
  dispatchRun(sessionId, text, images, { suppressCacheWarning: force }, turn)
  return new Response(null, { status: 202, headers: corsHeaders(req) })
}

async function trySteer(sessionId: string, message: HitlMessage, delivery: "steer" | "interject") {
  const done = runDone.get(sessionId)
  if (!done || message.beforeStart) return null
  const { prompt, shown, from, images } = message
  if (harnessDriverForProvider(effectiveSessionSelection(sessionId).provider)) {
    if (delivery !== "steer" || images?.length || !await steerHarness(sessionId, prompt).catch(() => false)) return null
  } else {
    const buffer = interjections.get(sessionId) ?? new InterjectionBuffer()
    const note = { id: randomUUID(), text: shown, prompt, from, images }
    if (delivery === "steer") steerAtBoundary(buffer, note, () => detachThreadForSteer(sessionId))
    else buffer.push(note)
    interjections.set(sessionId, buffer)
  }
  emitTo(sessionId, {
    type: "message.interjection", sessionId, text: shown, from, injected: false,
    ...(images?.length ? { imageCount: images.length } : {}),
  })
  return { done }
}

function startQueuedPrompt(sessionId: string, entry: HitlMessage): void {
  entry.beforeStart?.()
  const turn = entry.shown ? beginUserTurn(sessionId, entry.shown) : undefined
  if (entry.shown || entry.images?.length) {
    emitTo(sessionId, {
      type: "message.user", text: entry.shown, from: entry.from,
      ...(entry.images?.length ? { imageCount: entry.images.length } : {}),
    })
  }
  const done = AsyncLocalStorageProviderSingleton.getInstance().run(undefined,
    () => startRun(sessionId, entry.prompt, entry.images, undefined, turn))
  void done.then(entry.done, entry.done)
}

function emitQueueChanged(sessionId: string): void {
  emitTo(sessionId, {
    type: "queue.changed", sessionId, entries: promptQueues.get(sessionId)?.snapshot() ?? [], running: running.has(sessionId),
  })
}

installHitlDelivery({
  // Runs now report success as a boolean; steering callers only need "settled".
  steer: async (sessionId, message, delivery) => {
    const steered = await trySteer(sessionId, message, delivery)
    return steered && { done: steered.done.then(() => undefined) }
  },
  enqueue(sessionId, message) {
    if (!running.has(sessionId)) {
      startQueuedPrompt(sessionId, message)
      return "now"
    }
    const queue = promptQueues.get(sessionId) ?? new PromptQueue()
    queue.enqueue({ ...message, kind: "prompt" })
    promptQueues.set(sessionId, queue)
    emitQueueChanged(sessionId)
    return "queued"
  },
  queue: (id) => promptQueues.get(id),
  changed: emitQueueChanged,
  start: startQueuedPrompt,
})

/** Record a visible root user turn before its transcript event so rewind can
 * remove that event and everything after it. Snapshot failure is intentional
 * degradation: the agent still runs, but that point is unavailable to rewind. */
function beginUserTurn(sessionId: string, text: string): number {
  const turn = Store.startTurn(sessionId, text, null)
  if (Store.repositoryScopeOf(sessionId) === "none") return turn
  const workspace = Store.workspaceOf(sessionId) ?? LAUNCH_WORKSPACE
  void snapshotWorkspaceAsync(workspace, `refs/sessions/${sessionId}`).then((snapshot) => {
    Store.setTurnSnapshot(sessionId, turn, snapshot)
  })
  return turn
}

function sessionIsBusy(sessionId: string): boolean {
  const activeChildren = new Map<string, boolean>()
  for (const ev of Store.statusEvents(sessionId)) {
    if (ev.type === "thread.spawn") activeChildren.set(ev.threadId, true)
    if (ev.type === "thread.status") activeChildren.set(ev.threadId, ev.status === "running")
  }
  return running.has(sessionId) || [...activeChildren.values()].some(Boolean)
}


// Wire the inter-session tools (list_sessions / send_to_session) to this
// module's run machinery. Bus deliveries never abort in-flight turns — they
// queue behind them (see session-bus.ts).
installSessionBus({
  prepareSession(sessionId) {
    return Store.isArchived(sessionId) ? rehydrateSession(sessionId) : Promise.resolve(Store.exists(sessionId))
  },
  emitUserMessage(sessionId, text, from) {
    const turn = beginUserTurn(sessionId, text)
    const turns = busTurns.get(sessionId) ?? []
    turns.push(turn)
    busTurns.set(sessionId, turns)
    emitTo(sessionId, { type: "message.user", text, from })
  },
  emitEvent(sessionId, ev) {
    emitTo(sessionId, ev)
    if (ev.type === "request.update") notifyShellSessionChanged(sessionId)
  },
  emitLiveEvent(sessionId, ev) {
    emitLiveTo(sessionId, ev)
  },
  dispatch(sessionId, text, outputId) {
    // A bus delivery can originate INSIDE another session's tool call
    // (send_to_session, ship_goal). Run the new session's turn on a CLEARED
    // async-local store so its LLM tokens stream only through its own
    // iterator — not into the sender's `messages` stream via the ambient
    // callback context (same isolation as ThreadManager.spawn).
    const turns = busTurns.get(sessionId)
    const turn = turns?.shift()
    if (turns?.length === 0) busTurns.delete(sessionId)
    return AsyncLocalStorageProviderSingleton.getInstance().run(undefined, () => startRun(sessionId, text, undefined, outputId ? { outputId } : undefined, turn))
  },
  isRunning(sessionId) {
    return running.has(sessionId)
  },
  signal(sessionId) {
    return requestSignals.get(sessionId)
  },
  isHeld(sessionId) {
    return usageHoldFor(sessionId) !== null
  },
  interrupt(sessionId) {
    const ac = running.get(sessionId)
    if (!ac) return false
    ac.abort()
    cancelSecretRequests(sessionId)
    return true
  },
})

// Background tasks must not inherit an ambient tool-call AsyncLocalStorage
// context: their wake turns belong exclusively to their owning session.
installBackgroundDispatcher({
  isRunning: (sessionId) => running.has(sessionId) || usageHoldFor(sessionId) !== null,
  wake(sessionId, prompt, shownText, from, provenance) {
    const turn = beginUserTurn(sessionId, shownText)
    emitTo(sessionId, { type: "message.user", text: shownText, from: from ?? "monitor" })
    void AsyncLocalStorageProviderSingleton.getInstance().run(undefined, () => startRun(sessionId, prompt, undefined, provenance ? { wakeProvenance: provenance } : undefined, turn))
  },
  changed(sessionId) { emitTo(sessionId, { type: "background.changed", sessionId, ...liveTaskCounts(sessionId) }) },
})
installPortEmitter((sessionId, ports) => emitLiveTo(sessionId, { type: "ports.changed", sessionId, ports }))

const ALLOWED_ORIGINS = new Set(["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:4620", "http://127.0.0.1:4620", "views://mainview"])
function corsHeaders(req?: Request): Record<string, string> {
  const origin = req?.headers.get("origin")
  return {
    ...(origin && ALLOWED_ORIGINS.has(origin) ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" } : {}),
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Last-Event-ID",
  }
}

function localDateString(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}
function validLocalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split("-").map(Number)
  return localDateString(new Date(year!, month! - 1, day!)) === value
}
function usageDateRange(fromValue: string | null, toValue: string | null): { from: string; to: string } | { error: string } {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const start = new Date(today); start.setDate(start.getDate() - 29)
  const from = fromValue ?? localDateString(start), to = toValue ?? localDateString(today)
  if (!validLocalDate(from) || !validLocalDate(to)) return { error: "from and to must be valid YYYY-MM-DD dates" }
  if (from > to) return { error: "from must not be after to" }
  return { from, to }
}

function json(body: unknown, status = 200, req?: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(req) },
  })
}

/** A retiring server still serves reads and finishes its in-flight runs, but
 *  refuses anything that would START a new turn — that work belongs to its
 *  successor. Returns null while this server is healthy. */
function refuseWhileRetiring(req: Request): Response | null {
  return drain.draining ? json({ error: DRAIN_REFUSAL }, 503, req) : null
}

/** Apply request-specific CORS after a route has constructed its response. */
function finalizeCors(req: Request, response: Response): Response {
  const origin = req.headers.get("origin")
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return response
  const headers = new Headers(response.headers)
  headers.set("Access-Control-Allow-Origin", origin)
  const vary = headers.get("Vary")
  if (!vary) headers.set("Vary", "Origin")
  else if (!vary.split(",").some((value) => value.trim().toLowerCase() === "origin")) headers.set("Vary", `${vary}, Origin`)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

function withCors<T extends { fetch: (req: Request, ...args: any[]) => Response | Promise<Response> }>(options: T): T {
  const fetch = options.fetch
  return {
    ...options,
    async fetch(req: Request, ...args: any[]): Promise<Response> {
      return finalizeCors(req, await fetch(req, ...args))
    },
  } as T
}

const port = Number(process.env.CHUNKY_PORT) || DEFAULT_PORT
const launcherManaged = !!process.env.CHUNKY_SERVER_NONCE
const serverLeases = launcherManaged ? new ServerLeaseTracker(() => Date.now(), 30_000, 30_000) : null
// Test-only orphan protection. Direct integration-test children opt in with the
// spawning test runner's pid; installed, launcher-managed, and dev servers
// never receive this variable and retain their normal lifetime.
// Retirement after a launcher replaced this build with a newer one. Draining
// refuses NEW turns but never interrupts work already in flight (see drain.ts).
// The timeout is tunable so tests need not wait five minutes.
const drainTimeoutMs = Number(process.env.CHUNKY_DRAIN_TIMEOUT_MS) || DRAIN_TIMEOUT_MS
const drain = new DrainCoordinator(() => Date.now(), drainTimeoutMs)

// This is deliberately fire-and-forget: a GitHub outage must never affect boot.
const previousUpdateCheck = readPersistedCheck()
// Re-check immediately if the persisted result predates the running version
// (i.e. we just updated), not only when it is older than 24h.
if (!previousUpdateCheck?.checkedAt || previousUpdateCheck.current !== currentVersion() || Date.now() - previousUpdateCheck.checkedAt >= 24 * 60 * 60 * 1000) {
  void checkForUpdate().then(persistCheck).catch(() => {})
void seedDefaultSkillRepos().catch(() => {})
}

// Incognito sessions and their registry are memory-only and intentionally vanish
// on restart; no durable-session rehydration is performed.
rmSync(join(tmpdir(), "chunky-incognito"), { recursive: true, force: true })

if (getGithubConfig()?.org) void startPrReviewsPoller()

const serverVersion = (() => {
  try {
    const value = JSON.parse(readFileSync(join(import.meta.dir, "../../../package.json"), "utf8")) as { version?: unknown }
    return typeof value.version === "string" && value.version ? value.version : undefined
  } catch { return undefined }
})()
const managedServer = !!(process.env.CHUNKY_SERVER_NONCE && process.env.CHUNKY_SERVER_ID && process.env.CHUNKY_BUILD_ID && process.env.CHUNKY_VERSION)

/** Opt-in request log (CHUNKY_REQUEST_LOG=1): method, pathname, status, and
 * handler wall time only; never query strings, headers, or bodies. */
function withRequestLog<T extends { fetch: (req: Request, ...args: any[]) => Response | Promise<Response> }>(options: T): T {
  if (!REQUEST_LOG_ENABLED) return options
  const fetch = options.fetch
  return {
    ...options,
    async fetch(req: Request, ...args: any[]): Promise<Response> {
      const started = performance.now()
      const response = await fetch(req, ...args)
      const pathname = new URL(req.url).pathname
      const loggedPath = pathname.startsWith("/hooks/") ? "/hooks/[redacted]" : pathname
      console.log(`[http] ${req.method} ${loggedPath} ${response.status} ${(performance.now() - started).toFixed(1)}ms`)
      return response
    },
  } as T
}

const server = Bun.serve(withRequestLog(withCors({
  port,
  idleTimeout: 0, // never time out SSE connections
  async fetch(req, server) {
    // Authenticate every request, including loopback. Query-token auth keeps
    // native EventSource-compatible clients working when headers are limited.
    const requestUrl = new URL(req.url)
    if (requestUrl.pathname.startsWith("/api/artifacts/view/")) {
      const artifact = await serveArtifactView(req, requestUrl)
      if (artifact) return artifact
    }
    const origin = req.headers.get("origin")
    if (origin && !ALLOWED_ORIGINS.has(origin)) return json({ error: "origin not allowed" }, 403, req)
    // This managed-server discovery response contains only public identity
    // metadata (workspace name, version/build identifiers, port, and nonce),
    // never credentials or session data. Keep it readable by the launcher so
    // it can discover an existing server before it has loaded its settings.
    if (req.method === "GET" && requestUrl.pathname === SERVER_IDENTITY_PATH) {
      const workspace = process.env.CHUNKY_WORKSPACE
      const version = process.env.CHUNKY_VERSION
      const buildId = process.env.CHUNKY_BUILD_ID
      const nonce = process.env.CHUNKY_SERVER_NONCE
      const id = process.env.CHUNKY_SERVER_ID
      if (!workspace || !version || !buildId || !nonce || !id) return json({ error: "launcher identity unavailable" }, 404)
      // `retiring` is additive: launchers that predate draining ignore it,
      // newer ones use it to stop handing this server new clients.
      const retirement = drain.snapshot()
      return json({
        workspace, version, buildId, nonce, id, port: server.port,
        retiring: retirement.retiring,
        ...(retirement.retiring
          ? { retiringSince: retirement.since, retiringDeadline: retirement.deadline }
          : {}),
      })
    }
    // CORS preflight cannot carry the actual bearer header. It is harmless on
    // its own (no application route is dispatched) and lets real webviews make
    // the subsequent authenticated request.
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) })
    // Harness agents reach the orchestration MCP endpoint with per-session
    // tokens (never the server token), checked inside the handler.
    if (requestUrl.pathname === "/mcp") return handleMcpRequest(req)
    if (requestUrl.pathname.startsWith("/hooks/")) {
      return refuseWhileRetiring(req) ?? handleScheduledWebhook(req, requestUrl)
    }
    const token = getServerToken()
    if (req.headers.get("authorization") !== `Bearer ${token}` && requestUrl.searchParams.get("token") !== token) return json({ error: "unauthorized" }, 401, req)

    const url = requestUrl
    const { pathname } = url

    if (pathname === SERVER_LEASES_PATH && serverLeases && (req.method === "POST" || req.method === "DELETE")) {
      const body = await req.json().catch(() => null) as { token?: unknown } | null
      if (!body || typeof body.token !== "string" || !body.token) return json({ error: "missing lease token" }, 400)
      if (req.method === "POST") serverLeases.attach(body.token)
      else serverLeases.release(body.token)
      return json({ leases: serverLeases.size })
    }

    // Orchestration + feature routes (harnesses, search, tasks, personas, and
    // everything registered in orchestration/features/*). Each returns null for
    // requests it doesn't own, so existing routes below are unaffected.
    if (pathname.startsWith("/api/")) {
      const handled = await handleOrchestrationRoute(req, url, (body, status) => json(body, status, req))
      if (handled) return handled
    }

    if (req.method === "GET" && pathname === ROUTES.updateStatus) {
      // A record persisted by an older build (e.g. before `chunky update`) may
      // claim a version we already run — never surface that as an update.
      const check = readPersistedCheck()
      if (!check || check.current !== currentVersion()) return json({ current: currentVersion(), latest: null, available: false })
      return json(check)
    }

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(req) })
    }

    // ---- Desktop relay pairing (authenticated local API) ----
    if (req.method === "GET" && pathname === ROUTES.relay) {
      return json(relayStatus() satisfies RelayStatusResponse)
    }
    if (req.method === "POST" && pathname === ROUTES.relayBegin) {
      try {
        return json(await relayPairing.begin() satisfies RelayBeginPairingResponse)
      } catch (err) {
        return json({ error: (err as Error).message }, 409)
      }
    }
    if (req.method === "POST" && pathname === ROUTES.relayPoll) {
      const { result, config } = await relayPairing.poll()
      // A successful claim is QR-secret authenticated and persisted before it
      // reaches here. Keep the handle to prevent duplicate uplinks on re-poll.
      if (config && process.env.CHUNKY_RELAY !== "0" && !relayUplink) {
        relayUplink = startUplink({
          config,
          localBaseUrl: `http://127.0.0.1:${server.port}`,
          log: (message) => console.log(`[relay] ${message}`),
        })
      }
      return json(result satisfies RelayPollPairingResponse)
    }

    // ---- Remote MCP / OAuth routes ----
    if (req.method === "GET" && pathname === ROUTES.mcpServers) {
      const configured = loadSettings().mcpServers ?? {}
      const servers = Object.entries(configured).map(([id, cfg]) => ({ id, url: cfg.type === "stdio" ? "" : cfg.url, enabled: cfg.enabled !== false, status: cfg.enabled === false ? "unconfigured" as const : isMcpAuthorized(id) ? "connected" as const : "needs-auth" as const }))
      return json({ servers } satisfies McpServersResponse)
    }
    const mcpMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/(authorize|status|logout)$/)
    if (mcpMatch) {
      const id = decodeURIComponent(mcpMatch[1]!), action = mcpMatch[2], cfg = mcpConfig(id)
      if (!cfg) return json({ error: `MCP server "${id}" is not configured` }, 404)
      if (action === "authorize" && req.method === "POST") return json(await startMcpAuthorization(id))
      if (action === "status" && req.method === "GET") return json({ status: isMcpAuthorized(id) ? "connected" : "needs-auth" })
      if (action === "logout" && req.method === "POST") { AuthStore.remove(`mcp-${id}`); return json({ ok: true }) }
    }

    // ---- Provider / OAuth routes (additive; independent of sessions) ----

    if (req.method === "GET" && pathname === ROUTES.onboarding) {
      return onboardingResponse()
    }
    if (req.method === "POST" && pathname === ROUTES.onboardingApply) {
      const body = await req.json().catch(() => null) as { mode?: ModeSpec; name?: string } | null
      const spec = body?.mode
      if (!spec?.provider || !spec.model) return json({ error: "mode provider and model are required" }, 400)
      const name = body?.name?.trim() || "default"
      if (!/^[\w+.-]{1,40}$/.test(name)) return json({ error: "invalid mode name" }, 400)
      try { applyOnboardingMode(name, spec) } catch (err) { return json({ error: (err as Error).message }, err instanceof ModeProvidersNotReadyError ? 409 : 404) }
      broadcastLive({ type: "mode.applied", name, spec })
      return json({ applied: name, spec } satisfies OnboardingApplyResponse)
    }
    if (req.method === "POST" && pathname === ROUTES.customProvider) {
      const body = await req.json().catch(() => null) as { id?: string; label?: string; baseURL?: string; billing?: "subscription" | "metered"; defaultModel?: string; key?: string } | null
      if (!body?.id || !body.label || !body.baseURL) return json({ error: "id, label, and baseURL are required" }, 400)
      try { return json(saveCustomProvider({ id: body.id, label: body.label, baseURL: body.baseURL, billing: body.billing, defaultModel: body.defaultModel, key: body.key })) }
      catch (err) { return json({ error: (err as Error).message }, 400) }
    }
    const providerKeyMatch = pathname.match(/^\/api\/providers\/([^/]+)\/key$/)
    if (providerKeyMatch && req.method === "POST") {
      const providerId = decodeURIComponent(providerKeyMatch[1]!)
      const body = await req.json().catch(() => ({})) as ProviderKeyRequest
      if (providerId === "telnyx" && typeof body.key === "string" && body.key.trim()) {
        body.key = body.key.trim()
        try { await fetchTelnyxModels(body.key) }
        catch { return json({ error: "Could not verify the Telnyx key. Check your API key, account permissions, and connection, then retry." }, 400) }
      }
      return json(submitProviderKey(providerId, body) satisfies ProviderKeyResponse)
    }
    if (req.method === "POST" && pathname === ROUTES.onboardingComplete) {
      return json({ onboardedAt: setOnboardedAt() })
    }

    // GET /api/providers -> ProvidersListResponse ({ id, label, billing, ready, active, auth })
    if (req.method === "GET" && pathname === "/api/providers") {
      const active = activeProviderId()
      return json({
        providers: await Promise.all(listProviders(new URL(req.url).searchParams.get("session")).map(async (p): Promise<ProviderListRow> => {
          const driver = p.runtime === "harness" ? harnessDriverForProvider(p.id) : undefined
          const harness = driver ? await harnessInfo(driver) : undefined
          const auth = providerAuthInfo(p)
          return {
            id: p.id,
            label: p.label,
            billing: p.billing,
            enabled: isProviderEnabled(p.id),
            ready: providerReady(p, auth),
            active: p.id === active,
            auth,
            ...(harness ? { harness } : {}),
          }
        })),
      } satisfies ProvidersListResponse)
    }

    if (req.method === "GET" && pathname === ROUTES.providerQuotas) {
      return json(await providerQuotas() satisfies ProviderQuotasResponse)
    }

    if (req.method === "GET" && pathname === ROUTES.usageResources) {
      const raw = new URL(req.url).searchParams.get("hours")
      const parsed = raw == null || raw === "" ? 24 : Number(raw)
      if (!Number.isFinite(parsed)) return json({ error: "hours must be a number" }, 400)
      const hours = Math.min(720, Math.max(1, Math.round(parsed)))
      const windowMs = hours * 3_600_000
      const toTs = Date.now()
      const body: ResourceUsageResponse = buildResourceUsageResponse(Store.resourceUsage(toTs - windowMs, toTs + 1), {
        intervalMs: RESOURCE_SAMPLE_INTERVAL_MS,
        windowMs,
      })
      return json(body)
    }

    if (req.method === "GET" && (pathname === ROUTES.usageSeries || pathname === ROUTES.usageBreakdown)) {
      const params = new URL(req.url).searchParams
      const scope = params.get("scope") ?? "all"
      const session = params.get("session") ?? undefined
      if (scope !== "all" && scope !== "session") return json({ error: "scope must be all or session" }, 400)
      if (scope === "session" && !session) return json({ error: "session is required when scope=session" }, 400)
      const range = usageDateRange(params.get("from"), params.get("to"))
      if ("error" in range) return json({ error: range.error }, 400)
      const billing = new Map(listProviders(scope === "session" ? session ?? null : null).map((provider) => [provider.id,
        provider.billing === "subscription" ? "subscription" : provider.billing === "metered" ? "api-key" : null]))
      const target: { scope: "all" | "session"; sessionId?: string } = { scope, ...(session ? { sessionId: session } : {}) }
      if (pathname === ROUTES.usageSeries) {
        const body: UsageSeriesResponse = Store.usageSeries(target, range.from, range.to, (provider) => billing.get(provider) ?? null)
        return json(body)
      }
      const body: UsageBreakdownResponse = Store.usageBreakdown(target, range.from, range.to, (provider) => billing.get(provider) ?? null)
      return json(body)
    }

    if (req.method === "GET" && pathname === ROUTES.usageCache) {
      const session = new URL(req.url).searchParams.get("session")
      if (!session) return json({ error: "session is required" }, 400)
      if (!Store.exists(session)) return json({ error: "unknown session" }, 400)
      const body: SessionCacheMetrics = Store.sessionCacheMetrics(session)
      return json(body)
    }

    if (req.method === "GET" && pathname === "/api/usage") {
      const session = new URL(req.url).searchParams.get("session")
      if (!session) return json({ error: "session is required" }, 400)
      const roles = Store.usageRows(session).map((r) => ({ role: r.role, provider: r.provider, model: r.model,
        effort: r.effort ?? null, inputTokens: r.inputTokens ?? 0, outputTokens: r.outputTokens ?? 0,
        reasoningTokens: r.reasoningTokens ?? 0, cacheReadTokens: r.cacheReadTokens ?? 0,
        cacheWriteTokens: r.cacheWriteTokens ?? 0, cost: r.cost == null ? null : Number(r.cost), requests: r.requests }))
      const known = roles.every((r) => r.cost != null)
      return json({ roles, totals: { inputTokens: roles.reduce((n, r) => n + r.inputTokens, 0), outputTokens: roles.reduce((n, r) => n + r.outputTokens, 0), cost: known ? roles.reduce((n, r) => n + (r.cost ?? 0), 0) : null } })
    }
    if (req.method === "GET" && pathname === "/api/scoreboard") {
      const session = new URL(req.url).searchParams.get("session") ?? undefined
      return json({ rows: Store.scoreboardRows(session).map((r) => {
        const cost = r.totalCost == null ? null : Number(r.totalCost), avg = r.avgRating == null ? null : Number(r.avgRating)
        return { provider: r.provider, model: r.model, effort: r.effort ?? null, kind: r.kind, seat: r.seat ?? null, samples: r.samples, avgRating: avg,
          ratedCount: r.ratedCount, reworkRate: r.reworkRate == null ? null : Number(r.reworkRate), totalCost: cost, totalTokens: r.totalTokens ?? 0,
          ratingPerDollar: avg != null && cost != null && cost > 0 ? avg / (cost / r.samples) : null }
      }) })
    }

    // Workflow worker routing: zero-config effective targets plus optional user exceptions.
    if (pathname === "/api/workflow-targets" && req.method === "GET") {
      return json({ targets: await availableWorkflowTargets() })
    }
    if (pathname === "/api/workflow-targets" && (req.method === "PUT" || req.method === "DELETE")) {
      try {
        const body = (await req.json()) as {
          provider?: string
          model?: string
          tags?: unknown
          automatic?: unknown
          effort?: Effort
        }
        if (!body.provider || !body.model) return json({ error: "provider and model are required" }, 400)
        const workflowProvider = getProvider(body.provider)
        if (!workflowProvider) return json({ error: `unknown provider "${body.provider}"` }, 404)
        if (req.method === "PUT" && workflowProvider.ready()) {
          const known = await listAllKnownModelsFor(body.provider)
          if (!known.some((model) => model.id === body.model)) {
            return json({ error: `unknown model "${body.model}" for provider "${body.provider}"` }, 404)
          }
        }
        if (req.method === "DELETE") {
          setWorkflowTargetOverride(body.provider, body.model, null)
        } else {
          if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) {
            return json({ error: "tags must be an array of strings" }, 400)
          }
          if (body.automatic !== undefined && typeof body.automatic !== "boolean") {
            return json({ error: "automatic must be a boolean" }, 400)
          }
          if (body.effort !== undefined && !isEffort(body.effort)) {
            return json({ error: "effort must be low, medium, high, xhigh, or max" }, 400)
          }
          setWorkflowTargetOverride(body.provider, body.model, {
            ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
            ...(body.automatic !== undefined ? { automatic: body.automatic } : {}),
            ...(body.effort !== undefined ? { effort: body.effort } : {}),
          })
        }
        return json({ ok: true })
      } catch (err) {
        return json({ error: (err as Error).message }, 400)
      }
    }

    // POST /api/auth/:id/login -> { url, userCode?, instructions } (initiate login)
    const loginMatch = pathname.match(/^\/api\/auth\/([^/]+)\/login$/)
    if (loginMatch && req.method === "POST") {
      const id = loginMatch[1]!
      const provider = getProvider(id)
      if (!provider) return json({ error: `unknown provider "${id}"` }, 404)
      if (!provider.login) return json({ error: `provider "${id}" has no login flow` }, 400)
      let method: string | undefined
      try {
        const body = (await req.json().catch(() => ({}))) as { method?: unknown }
        if (typeof body?.method === "string") method = body.method
      } catch {
        // no/invalid body -> default flow
      }
      try {
        const initiation = await provider.login(method)
        return json(initiation)
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 502)
      }
    }

    // POST /api/auth/:id/test -> AuthTestResult. OAuth providers refresh/probe
    // through ensureAuth (always a real probe: Anthropic bypasses its success
    // cache here); key-only providers report their existing readiness.
    const testMatch = pathname.match(/^\/api\/auth\/([^/]+)\/test$/)
    if (testMatch && req.method === "POST") {
      const id = testMatch[1]!
      const provider = getProvider(id)
      if (!provider) return json({ ok: false, error: `unknown provider "${id}"` } satisfies AuthTestResult, 404)
      try {
        await Promise.race([
          id === "anthropic" ? ensureAnthropicAuth({ force: true }) : provider.ensureAuth ? provider.ensureAuth() : Promise.resolve(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), 20_000)),
        ])
        const auth = providerAuthInfo(provider)
        if (auth.state === "expired" || auth.state === "missing") return json({ ok: false, error: auth.detail ?? `provider "${id}" is not ready` } satisfies AuthTestResult)
        if (!providerReady(provider, auth)) return json({ ok: false, error: `provider "${id}" is not ready` } satisfies AuthTestResult)
        return json({ ok: true } satisfies AuthTestResult)
      } catch (err) {
        return json({ ok: false, error: (err as Error)?.message ?? String(err) } satisfies AuthTestResult)
      }
    }

    // POST /api/auth/:id/logout -> AuthLogoutResult. ready() is intentionally
    // unchanged; its normal AuthStore lookup immediately reflects this removal.
    // Providers with their own credential store (Claude OAuth) also run their
    // provider-owned sign-out.
    const logoutMatch = pathname.match(/^\/api\/auth\/([^/]+)\/logout$/)
    if (logoutMatch && req.method === "POST") {
      const id = logoutMatch[1]!
      const provider = getProvider(id)
      if (!provider) return json({ error: `unknown provider "${id}"` }, 404)
      AuthStore.remove(id)
      try { await provider.logout?.() } catch { /* best effort; AuthStore removal already happened */ }
      return json({ ok: true } satisfies AuthLogoutResult)
    }

    // GET /api/auth/:id/status -> ProviderAuthStatusResponse (cached verified
    // state; never probes — POST /test does).
    const statusMatch = pathname.match(/^\/api\/auth\/([^/]+)\/status$/)
    if (statusMatch && req.method === "GET") {
      const id = statusMatch[1]!
      const provider = getProvider(id)
      if (!provider) return json({ error: `unknown provider "${id}"` }, 404)
      const auth = providerAuthInfo(provider)
      return json({ ready: providerReady(provider, auth), auth } satisfies ProviderAuthStatusResponse)
    }

    const enabledMatch = pathname.match(/^\/api\/providers\/([^/]+)\/enabled$/)
    if (enabledMatch && req.method === "PUT") {
      const id = decodeURIComponent(enabledMatch[1]!)
      if (!getProvider(id)) return json({ error: `unknown provider "${id}"` }, 404)
      const body = await req.json().catch(() => null) as { enabled?: unknown } | null
      if (typeof body?.enabled !== "boolean") return json({ error: "enabled must be a boolean" }, 400)
      setProviderEnabled(id, body.enabled)
      invalidateAgent()
      return json({ id, enabled: body.enabled })
    }

    // POST /api/providers/:id/select -> { active } (set active provider for new sessions)
    const selectMatch = pathname.match(/^\/api\/providers\/([^/]+)\/select$/)
    if (selectMatch && req.method === "POST") {
      const id = selectMatch[1]!
      const provider = getProvider(id)
      if (!provider) return json({ error: `unknown provider "${id}"` }, 404)
      if (!isProviderEnabled(id)) return json({ error: `Provider ${id} is disabled. Enable it in /settings.` }, 400)
      setActiveProviderId(id)
      return json({ active: id })
    }

    // GET /api/providers/:id/models -> { models: ModelInfo[] } (fuzzy picker source)
    const modelsMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models$/)
    if (modelsMatch && req.method === "GET") {
      const id = modelsMatch[1]!
      if (!getProvider(id)) return json({ error: `unknown provider "${id}"` }, 404)
      try {
        return json({ models: await listModelsFor(id, new URL(req.url).searchParams.get("session")) })
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 502)
      }
    }

    // Complete model catalog + checked availability, including hidden models.
    const availabilityMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models\/availability$/)
    if (availabilityMatch && req.method === "GET") {
      try {
        return json(await getModelAvailability(availabilityMatch[1]!))
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 400)
      }
    }
    if (availabilityMatch && req.method === "PUT") {
      try {
        const body = (await req.json()) as { available?: unknown }
        return json(await setModelAvailability(availabilityMatch[1]!, body.available))
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 400)
      }
    }

    // POST /api/providers/:id/models/catalog — live persistent add/hide/restore.
    const catalogMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models\/catalog$/)
    if (catalogMatch && req.method === "POST") {
      const provider = catalogMatch[1]!
      try {
        const body = (await req.json()) as { action?: ModelCatalogAction; model?: string }
        if (!body.action || !["add", "hide", "restore", "list"].includes(body.action)) {
          return json({ error: "action must be add, hide, restore, or list" }, 400)
        }
        return json(await manageModelCatalog(body.action, provider, body.model))
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 400)
      }
    }

    // GET lists managed skill packs and their enabled skills; POST mutates a
    // repository or an individual skill. Kept structured for both desktop UI
    // and TUI manager (the agent uses the same underlying service directly).
    if (pathname === "/api/skill-repos" && (req.method === "GET" || req.method === "POST")) {
      try {
        if (req.method === "GET") return json(await manageSkillRepos("list"))
        const body = (await req.json()) as { action?: SkillRepoMutationAction; url?: string; id?: string; branch?: string; subdir?: string; skill?: string; binding?: import("@chunky/protocol").SkillModelBinding }
        if (!body.action || !["add", "remove", "update", "list", "enable", "disable", "bind", "unbind"].includes(body.action)) {
          return json({ error: "action must be add, remove, update, list, enable, disable, bind, or unbind" }, 400)
        }
        return json(await manageSkillRepos(body.action, body))
      } catch (err) {
        return json({ error: (err as Error).message }, 400)
      }
    }

    // The desktop app's built-in browser pane announces its CDP endpoint here on
    // startup, and agent tooling reads it back to drive that pane.
    //
    // In-memory and last-writer-wins on purpose: the endpoint is only meaningful
    // while that app process is alive, so persisting it would hand out a dead
    // port after a restart. If two apps point at one server, the most recent
    // announcement wins — which is also the one the user is looking at.
    if (pathname === ROUTES.appBrowser && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") return json({ browser: getAppBrowserEndpoint() } satisfies AppBrowserResponse)
      const body = (await req.json().catch(() => ({}))) as Partial<AppBrowserAnnounce>
      try { return json({ browser: setAppBrowserEndpoint(body as AppBrowserAnnounce) } satisfies AppBrowserResponse) }
      catch (err) { return json({ error: (err as Error).message }, 400) }
    }

    // Desktop Zoo loopback service announcement. The bearer token remains
    // process-local and is never included in this route's response.
    if (pathname === ROUTES.appZoo && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") return json({ connected: hasAppZoo() } satisfies AppZooResponse)
      const body = (await req.json().catch(() => ({}))) as Partial<AppZooAnnounce>
      try {
        setAppZooEndpoint(body as AppZooAnnounce)
        return json({ connected: true } satisfies AppZooResponse)
      } catch (err) { return json({ error: (err as Error).message }, 400) }
    }

    if (pathname === "/api/skills" && req.method === "GET") {
      const session = url.searchParams.get("session")
      const workspace = session && Store.exists(session) ? Store.workspaceOf(session) : url.searchParams.get("workspace")
      const skills = workspace ? discoverSkills(workspace, { includeDisabled: true }) : discoverSkills(process.cwd(), { includeDisabled: true }).filter((s) => s.source !== "project")
      return json({ skills: skills.map((s) => ({ name: s.name, description: s.description, source: s.source, sourceLabel: s.sourceLabel, path: s.path, enabled: s.enabled !== false, ...(importedSkillBinding(s.name) ? { binding: importedSkillBinding(s.name) } : {}) })) })
    }
    if (pathname === "/api/skills" && req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { action?: "enable" | "disable"; name?: string; repoId?: string }
      if (!body.action || !body.name) return json({ error: "action and name are required" }, 400)
      if (body.repoId) {
        const { manageSkillRepos } = await import("./skill-repos.ts")
        return json(await manageSkillRepos(body.action, { id: body.repoId, skill: body.name }))
      }
      const disabled = new Set(loadSettings().disabledSkills ?? [])
      body.action === "disable" ? disabled.add(body.name) : disabled.delete(body.name)
      saveDisabledSkills([...disabled])
      return json({ action: body.action, name: body.name, enabled: body.action === "enable" })
    }

    // GET /api/model -> the current active selection, or a session's effective
    // pinned selection when `sessionId` is supplied. Session reads add the
    // backward-compatible `pinned` provenance flag.
    if (req.method === "GET" && pathname === "/api/model") {
      const sessionId = url.searchParams.get("sessionId") || undefined
      if (sessionId) {
        if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)

        const sel = effectiveSessionSelection(sessionId)
        return json({ provider: sel.provider, model: sel.model ?? null, effort: sel.effort ?? null, speed: sel.speed ?? null, solo: isSolo(sessionId), pinned: Store.agentConfigOf(sessionId) != null || Store.pinnedSelectionOf(sessionId) != null })
      }
      const provider = activeProviderId()
      const sel = selectionOf(provider)
      return json({ provider, model: sel.model ?? null, effort: sel.effort ?? null, speed: sel.speed ?? null, solo: getSolo() })
    }

    // POST /api/model/select { provider, model, effort?, speed?, sessionId?, remember? }
    //   -> persists the selection, makes that provider active, invalidates the
    //      agent cache (so the next turn rebuilds with the new model/knobs), and
    //      returns the now-active selection.
    if (req.method === "POST" && pathname === "/api/model/select") {
      let body: { provider?: unknown; model?: unknown; effort?: unknown; speed?: unknown; sessionId?: unknown; remember?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      if (body.remember !== undefined && typeof body.remember !== "boolean") return json({ error: "remember must be a boolean" }, 400)
      const provider = typeof body.provider === "string" ? body.provider : ""
      if (!getProvider(provider)) return json({ error: `unknown provider "${provider}"` }, 404)
      const model = typeof body.model === "string" && body.model.length > 0 ? body.model : undefined
      if (!model) return json({ error: "missing model" }, 400)
      const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined
      // Validate against the target session when present (not the global normal
      // context), so session-scoped incognito selections retain their policy.
      try { assertSelectionAllowed(sessionId ?? null, { provider, model }) } catch (err) { return json({ error: (err as Error).message }, 400) }

      const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
      const SPEEDS = ["standard", "fast"]
      const effort =
        typeof body.effort === "string" && EFFORTS.includes(body.effort) ? (body.effort as Effort) : undefined
      const speed =
        typeof body.speed === "string" && SPEEDS.includes(body.speed) ? (body.speed as Speed) : undefined

      if (sessionId && !Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      // TUI selections can also become the next conversation's default. Keep
      // explicit session-only callers and incognito choices isolated.
      if (!sessionId || (body.remember === true && !isIncognitoSession(sessionId))) {
        setActiveProviderId(provider)
        setSelection(provider, { model, effort, speed })
        Store.invalidateGlobalCompactionArtifacts(provider, model)
        setActiveMode(undefined)
        setSolo(true)
      }
      if (sessionId) {
        // A raw model choice supersedes a complete mode pin for this session.
        Store.setAgentConfig(sessionId, null)
        Store.pinSelection(sessionId, { provider, model, effort, speed, solo: true })
        invalidateAgent()
        const sel = effectiveSessionSelection(sessionId)
        return json({ provider: sel.provider, model: sel.model ?? null, effort: sel.effort ?? null, speed: sel.speed ?? null, solo: isSolo(sessionId), pinned: true })
      }
      invalidateAgent()
      const sel = selectionOf(provider)
      return json({ provider, model: sel.model ?? null, effort: sel.effort ?? null, speed: sel.speed ?? null, solo: true })
    }

    // GET /api/advisor -> { config, active } (the always-on advisor's config + readiness)
    if (req.method === "POST" && pathname === ROUTES.dream) {
      let body: { sessionId?: unknown } = {}
      try { body = (await req.json()) as typeof body } catch { return json({ error: "invalid JSON body" }, 400) }
      const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined
      const workspace = sessionId ? Store.workspaceOf(sessionId) : activeRepo()?.path
      if (!workspace) return json({ error: "unknown session or repository" }, 404)
      if (sessionId && isIncognitoSession(sessionId)) return json({ error: "dreaming is unavailable for incognito sessions" }, 403)
      const selection = sessionId ? effectiveSessionSelection(sessionId) : activeSelection()
      const ran = await dreamRepoMemory(workspace, selection, sessionId, true)
      return json({ ran })
    }

    // GET /api/advisor -> { config, active } (the always-on advisor's config + readiness)
    if (req.method === "GET" && pathname === "/api/advisor") {
      return json({ config: getAdvisor(), active: resolveAdvisorSelection() != null })
    }

    // POST /api/advisor { enabled?, provider?, model?, effort? }
    //   -> merge-persists the advisor config, invalidates the agent cache (so
    //      executors rebuild to add/drop the advisor tool), returns config + active.
    if (req.method === "POST" && pathname === "/api/advisor") {
      let body: { enabled?: unknown; provider?: unknown; model?: unknown; effort?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
      const patch: Partial<AdvisorConfig> = {}
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled
      if (typeof body.provider === "string") patch.provider = body.provider
      if (typeof body.model === "string") patch.model = body.model
      if (typeof body.effort === "string" && EFFORTS.includes(body.effort)) patch.effort = body.effort as Effort
      setAdvisor(patch)
      setSolo(false)
      invalidateAgent()
      return json({ config: getAdvisor(), active: resolveAdvisorSelection() != null })
    }

    if (req.method === "GET" && pathname === "/api/solo-advisor") {
      return json({ config: getSoloAdvisor(), active: resolveAdvisorSelection() != null })
    }
    if (req.method === "POST" && pathname === "/api/solo-advisor") {
      let body: { enabled?: unknown; provider?: unknown; model?: unknown; effort?: unknown }
      try { body = (await req.json()) as typeof body } catch { return json({ error: "invalid JSON body" }, 400) }
      const patch: Partial<SoloAdvisorConfig> = {}
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled
      if (typeof body.provider === "string") patch.provider = body.provider
      if (typeof body.model === "string") patch.model = body.model
      if (isEffort(body.effort)) patch.effort = body.effort
      setSoloAdvisor(patch)
      invalidateAgent()
      return json({ config: getSoloAdvisor(), active: resolveAdvisorSelection() != null })
    }

    // Global reviewer default. Active mode overrides are intentionally read-only
    // here: configuring the default must not overwrite a saved mode's intent.
    if (req.method === "GET" && pathname === ROUTES.review) {
      return json({ config: getReview(), effective: getEffectiveReview(), active: resolveReviewSelection() != null })
    }
    if (req.method === "POST" && pathname === ROUTES.review) {
      let body: { enabled?: unknown; provider?: unknown; model?: unknown; effort?: unknown }
      try { body = (await req.json()) as typeof body } catch { return json({ error: "invalid JSON body" }, 400) }
      const patch: Partial<ReviewConfig> = {}
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled
      if (typeof body.provider === "string") patch.provider = body.provider
      if (typeof body.model === "string") patch.model = body.model
      if (isEffort(body.effort)) patch.effort = body.effort
      setReview(patch)
      invalidateAgent()
      return json({ config: getReview(), effective: getEffectiveReview(), active: resolveReviewSelection() != null })
    }

    // GET /api/sidekick -> { config, seats } (the default seat + master switch,
    // plus the named domain seats; an unconfigured-but-enabled default seat
    // inherits the active selection, so there is no separate "active" readiness)
    if (req.method === "GET" && pathname === "/api/sidekick") {
      const sessionId = url.searchParams.get("sessionId") || undefined
      if (sessionId && !Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      return json({ config: effectiveSidekickConfig(sessionId), seats: effectiveSidekickSeats(sessionId) })
    }

    // POST /api/sidekick { enabled?, provider?, model?, effort?, seat? }
    //   -> no `seat`: merge-persists the DEFAULT seat config.
    //      `seat: "<name>"`: sets that NAMED seat (enabled:false deletes it).
    //   Either way invalidates the agent cache (executors rebuild so the tool,
    //   prompt seat list, and per-seat threads stay current).
    if (req.method === "POST" && pathname === "/api/sidekick") {
      let body: { enabled?: unknown; provider?: unknown; model?: unknown; effort?: unknown; seat?: unknown; sessionId?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
      const sessionId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : undefined
      if (sessionId && !Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      if (typeof body.seat === "string") {
        const name = body.seat.trim().toLowerCase()
        if (!isValidSeatName(name)) {
          return json({ error: `invalid seat name "${name}" — short lowercase slug, not "default"` }, 400)
        }
        if (sessionId) {
          const current = Store.sidekickOverrideOf(sessionId) ?? {}
          const seats = { ...(current.seats ?? {}) }
          if (body.enabled === false) {
            // Null clears this session's override and reveals the global seat.
            seats[name] = null
          } else {
            if (typeof body.provider !== "string" || typeof body.model !== "string") {
              return json({ error: "a named seat needs provider and model" }, 400)
            }
            seats[name] = {
              provider: body.provider,
              model: body.model,
              ...(typeof body.effort === "string" && EFFORTS.includes(body.effort) ? { effort: body.effort as Effort } : {}),
            }
          }
          Store.setSidekickOverride(sessionId, { ...current, seats })
        } else if (body.enabled === false) {
          setSidekickSeat(name, null)
          setSolo(false)
        } else {
          if (typeof body.provider !== "string" || typeof body.model !== "string") {
            return json({ error: "a named seat needs provider and model" }, 400)
          }
          setSidekickSeat(name, {
            provider: body.provider,
            model: body.model,
            ...(typeof body.effort === "string" && EFFORTS.includes(body.effort) ? { effort: body.effort as Effort } : {}),
          })
        }
        setSolo(false)
        invalidateAgent()
        return json({ config: effectiveSidekickConfig(sessionId), seats: effectiveSidekickSeats(sessionId) })
      }
      const patch: Partial<SidekickConfig> = {}
      if (typeof body.enabled === "boolean") patch.enabled = body.enabled
      if (typeof body.provider === "string") patch.provider = body.provider
      if (typeof body.model === "string") patch.model = body.model
      if (typeof body.effort === "string" && EFFORTS.includes(body.effort)) patch.effort = body.effort as Effort
      if (sessionId) {
        const current = Store.sidekickOverrideOf(sessionId) ?? {}
        Store.setSidekickOverride(sessionId, { ...current, config: { ...current.config, ...patch } })
      } else {
        setSidekick(patch)
        setSolo(false)
      }
      invalidateAgent()
      return json({ config: effectiveSidekickConfig(sessionId), seats: effectiveSidekickSeats(sessionId) })
    }

    // ---- Modes: named executor+advisor pairings (GET/POST /api/modes,
    // POST /api/modes/:name/apply, DELETE /api/modes/:name) ----

    // GET -> ModesResponse (saved modes + the current, possibly unsaved, pairing).
    if (req.method === "GET" && pathname === ROUTES.modes) {
      const ready = new Set(listProviders().filter((p) => p.ready()).map((p) => p.id))
      await ensureDefaultModes(ready)
      return json({ modes: listModes(), current: currentModeSpec() })
    }

    // POST { name, spec? } -> save a mode. Omitted spec snapshots the CURRENT
    // executor+advisor pairing under that name.
    if (req.method === "POST" && pathname === ROUTES.modes) {
      let body: { name?: unknown; spec?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      const name = typeof body.name === "string" ? body.name.trim() : ""
      if (!/^[\w+.-]{1,40}$/.test(name)) {
        return json({ error: "mode name must be 1-40 chars of letters, digits, _ + . -" }, 400)
      }
      const spec = (body.spec as ModeSpec | undefined) ?? currentModeSpec()
      if (!spec.provider || !spec.model) {
        return json({ error: "no model selected — pick one with /model before saving a mode" }, 400)
      }
      if (!getProvider(spec.provider)) return json({ error: `unknown provider "${spec.provider}"` }, 404)
      try { validateIncognitoMode(spec) } catch (err) { return json({ error: (err as Error).message }, 400) }
      saveMode(name, spec)
      return json({ modes: listModes(), current: currentModeSpec() })
    }

    // POST /api/modes/:name/apply -> set executor + advisor as one unit.
    // DELETE /api/modes/:name -> remove it.
    const modeMatch = pathname.match(/^\/api\/modes\/([^/]+?)(\/apply)?$/)
    if (modeMatch && pathname !== ROUTES.modes) {
      const name = decodeURIComponent(modeMatch[1]!)
      const isApply = Boolean(modeMatch[2])
      if (isApply && req.method === "POST") {
        const spec = getMode(name)
        if (!spec) return json({ error: `unknown mode "${name}"` }, 404)
        if (!getProvider(spec.provider)) return json({ error: `mode "${name}" uses unknown provider "${spec.provider}"` }, 400)
        try { validateIncognitoMode(spec) } catch (err) { return json({ error: (err as Error).message }, 400) }
        let body: { sessionId?: unknown } = {}
        try { body = (await req.json()) as typeof body } catch { /* body is optional */ }
        const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : undefined
        if (sessionId && !Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
        if (sessionId) {
          // Materialize every effective field. Legacy undefined mode fields keep
          // their current effective value, while explicit null keeps the global
          // mode semantics (off/reset). The resulting snapshot is independent.
          const advisor: AdvisorConfig = spec.advisor
            ? { enabled: true, provider: spec.advisor.provider, model: spec.advisor.model, effort: spec.advisor.effort }
            : { enabled: false }
          const review: ReviewConfig = spec.review === undefined
            ? getReview()
            : spec.review === null
              ? { enabled: false }
              : { enabled: true, provider: spec.review.provider, model: spec.review.model, effort: spec.review.effort }
          const sidekick: SidekickConfig = spec.sidekick === undefined
            ? effectiveSidekickConfig(sessionId)
            : spec.sidekick === null
              ? { enabled: true }
              : { enabled: true, provider: spec.sidekick.provider, model: spec.sidekick.model, effort: spec.sidekick.effort }
          const sidekickSeats = spec.sidekickSeats === undefined
            ? effectiveSidekickSeats(sessionId)
            : spec.sidekickSeats ?? {}
          Store.setAgentConfig(sessionId, {
            activeMode: name,
            selection: { provider: spec.provider, model: spec.model, effort: spec.effort, speed: spec.speed, solo: false },
            advisor,
            review,
            sidekick,
            sidekickSeats,
          })
          // A complete mode supersedes legacy raw-model and sidekick pins.
          Store.pinSelection(sessionId, null)
          Store.setSidekickOverride(sessionId, null)
          invalidateAgent()
          emitLiveTo(sessionId, { type: "mode.applied", name, spec, sessionId })
          return json({
            applied: name,
            provider: spec.provider,
            model: spec.model,
            effort: spec.effort ?? null,
            speed: spec.speed ?? null,
            advisor,
            advisorActive: resolveAdvisorSelection(sessionId) != null,
            review: { config: review, effective: review, active: resolveReviewSelection(sessionId) != null },
            sidekick,
            sidekickSeats,
          })
        }

        // No session id is the established Settings/global-default operation.
        setActiveMode(name)
        setSolo(false)
        setActiveProviderId(spec.provider)
        setSelection(spec.provider, { model: spec.model, effort: spec.effort, speed: spec.speed })
        if (spec.advisor) setAdvisor({ enabled: true, provider: spec.advisor.provider, model: spec.advisor.model, effort: spec.advisor.effort })
        else setAdvisor({ enabled: false })
        if (spec.sidekick) setSidekick({ enabled: true, provider: spec.sidekick.provider, model: spec.sidekick.model, effort: spec.sidekick.effort })
        else if (spec.sidekick === null) resetSidekickSeat()
        if (spec.sidekickSeats) setSidekickSeats(spec.sidekickSeats)
        else if (spec.sidekickSeats === null) setSidekickSeats({})
        invalidateAgent()
        broadcastLive({ type: "mode.applied", name, spec })
        const sel = selectionOf(spec.provider)
        return json({
          applied: name,
          provider: spec.provider,
          model: sel.model ?? null,
          effort: sel.effort ?? null,
          speed: sel.speed ?? null,
          advisor: getAdvisor(),
          advisorActive: resolveAdvisorSelection() != null,
          review: { config: getReview(), effective: getEffectiveReview(), active: resolveReviewSelection() != null },
          sidekick: getSidekick(),
          sidekickSeats: getSidekickSeats(),
        })
      }
      if (!isApply && req.method === "DELETE") {
        if (!deleteMode(name)) return json({ error: `unknown mode "${name}"` }, 404)
        return json({ modes: listModes(), current: currentModeSpec() })
      }
    }

    // GET/POST /api/cache-guard -> { tokens } — the confirm-before-resend
    // threshold: a send that would re-send ≥ tokens on a cold prompt cache is
    // refused (409) until confirmed. tokens: null disables the guard.
    if (pathname === ROUTES.cacheGuard) {
      if (req.method === "GET") return json({ tokens: getCacheGuardTokens() })
      if (req.method === "POST") {
        let body: { tokens?: unknown }
        try {
          body = (await req.json()) as typeof body
        } catch {
          return json({ error: "invalid JSON body" }, 400)
        }
        if (body.tokens !== null && typeof body.tokens !== "number") {
          return json({ error: "tokens must be a number or null" }, 400)
        }
        return json({ tokens: setCacheGuardTokens(body.tokens) })
      }
    }

    // GET/POST /api/evals -> { mode, stats } — sidekick eval recorder. Default is "record".
    if (pathname === ROUTES.evals) {
      if (req.method === "GET") {
        const body: EvalsResponse = evalsResponse(getEvalsMode())
        return json(body, 200, req)
      }
      if (req.method === "POST") {
        let body: { mode?: unknown }
        try {
          body = (await req.json()) as typeof body
        } catch {
          return json({ error: "invalid JSON body" }, 400, req)
        }
        if (body.mode !== "off" && body.mode !== "record") {
          return json({ error: "mode must be off or record" }, 400, req)
        }
        const next: EvalsResponse = evalsResponse(setEvalsMode(body.mode))
        return json(next, 200, req)
      }
    }

    if (req.method === "GET" && pathname === ROUTES.evalsCandidates) {
      return json({ candidates: listEvalCandidates() }, 200, req)
    }

    const evalCandidateMatch = pathname.match(/^\/api\/evals\/candidates\/([^/]+)(?:\/(transcript|promote|replay|replays))?$/)
    if (evalCandidateMatch) {
      const id = decodeURIComponent(evalCandidateMatch[1]!)
      const action = evalCandidateMatch[2]
      const evalError = (err: unknown): Response => {
        if (err instanceof EvalRecorderError) return json({ error: err.message }, err.status, req)
        throw err
      }
      try {
        if (req.method === "GET" && action === "transcript") {
          const transcript = readEvalTranscript(id)
          return new Response(transcript, {
            status: 200,
            headers: { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders(req) },
          })
        }
        if (req.method === "POST" && action === "replay") {
          let body: { provider?: unknown; model?: unknown; effort?: unknown } = {}
          const raw = await req.text()
          if (raw.trim()) {
            try { body = JSON.parse(raw) as typeof body }
            catch { return json({ error: "invalid JSON body" }, 400, req) }
          }
          if (body.provider !== undefined && typeof body.provider !== "string") {
            return json({ error: "provider must be a string" }, 400, req)
          }
          if (body.model !== undefined && typeof body.model !== "string") {
            return json({ error: "model must be a string" }, 400, req)
          }
          if (body.effort !== undefined && typeof body.effort !== "string") {
            return json({ error: "effort must be a string" }, 400, req)
          }
          return json(startEvalReplay(id, {
            ...(body.provider ? { provider: body.provider } : {}),
            ...(body.model ? { model: body.model } : {}),
            ...(body.effort ? { effort: body.effort } : {}),
          }), 200, req)
        }
        if (req.method === "GET" && action === "replays") {
          return json({ replays: listEvalReplays(id) }, 200, req)
        }
        if (req.method === "POST" && action === "promote") {
          let body: { bucket?: unknown } = {}
          const raw = await req.text()
          if (raw.trim()) {
            try { body = JSON.parse(raw) as typeof body }
            catch { return json({ error: "invalid JSON body" }, 400, req) }
          }
          if (body.bucket !== undefined && body.bucket !== "hard" && body.bucket !== "regression" && body.bucket !== "random") {
            return json({ error: "bucket must be hard, regression, or random" }, 400, req)
          }
          return json(promoteEvalCandidate(id, body.bucket), 200, req)
        }
        if (req.method === "GET" && !action) {
          return json(getEvalCandidateDetail(id), 200, req)
        }
        if (req.method === "DELETE" && !action) {
          deleteEvalCandidate(id)
          return json({ ok: true }, 200, req)
        }
      } catch (err) {
        return evalError(err)
      }
    }

    // GET /api/files/search?q=...&limit=20&repo=<id>&session=<id>
    //   -> { items: [{ path, name, kind: "file"|"directory" }] }
    // FFF-backed fuzzy search for @-mention autocomplete, scoped to one repo's
    // finder. A session scope is authoritative; repo/default is retained for
    // callers that do not provide one.
    if (req.method === "GET" && pathname === "/api/files/search") {
      const q = url.searchParams.get("q") ?? ""
      const limitRaw = Number(url.searchParams.get("limit") ?? "20")
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(limitRaw, 50)) : 20
      const repoParam = url.searchParams.get("repo")
      const scope = resolveFileSearchWorkspace(url.searchParams.get("session"), repoParam, {
        workspaceOf: (sessionId) => Store.workspaceOf(sessionId),
        repoPath: (repoId) => repoById(repoId)?.path ?? null,
        activeRepoPath: () => activeRepo()?.path ?? null,
      })
      if ("error" in scope) return json({ error: scope.error, items: [] }, scope.status)
      try {
        const finder = await getFinder(scope.workspace ?? undefined)
        const result = finder.mixedSearch(q, { pageSize: limit })
        if (!result.ok) return json({ error: result.error, items: [] }, 502)
        const items = result.value.items.slice(0, limit).map((mixed) => {
          if (mixed.type === "directory") {
            return {
              path: mixed.item.relativePath,
              name: mixed.item.dirName,
              kind: "directory" as const,
            }
          }
          return {
            path: mixed.item.relativePath,
            name: mixed.item.fileName,
            kind: "file" as const,
          }
        })
        return json({ items, totalMatched: result.value.totalMatched })
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err), items: [] }, 502)
      }
    }

    // GET /api/repos -> ReposResponse (list of folders + which is active)
    if (pathname === ROUTES.prReviewsConfig && req.method === "GET") {
      return json(githubConfigResponse(currentGithubOrgs()))
    }
    if (pathname === ROUTES.prReviewsConfig && req.method === "POST") {
      const body = await req.json().catch(() => null) as UpdatePrReviewsConfigRequest | null
      if (!body || (body.org !== undefined && typeof body.org !== "string") || (body.token !== undefined && typeof body.token !== "string") || (body.readyLabel !== undefined && typeof body.readyLabel !== "string")) return json({ error: "invalid GitHub PR review config" }, 400)
      setGithubConfig(body)
      if (body.org) void startPrReviewsPoller()
      return json(githubConfigResponse())
    }
    if (pathname === ROUTES.prReviews && req.method === "GET") {
      let state = currentPrReviews()
      if (!state && getGithubConfig()?.org) state = await pollPrReviews()
      state ??= { org: getGithubConfig()?.org ?? null, configured: !!getGithubConfig()?.token, mine: [], reviewQueue: [], fetchedAt: null }
      return json({ ...state, mine: joinPrLinks(state.mine), reviewQueue: joinPrLinks(state.reviewQueue) })
    }
    if (pathname === ROUTES.prReviewsRefresh && req.method === "POST") {
      const state = await pollPrReviews(true)
      return json({ ...state, mine: joinPrLinks(state.mine), reviewQueue: joinPrLinks(state.reviewQueue) })
    }
    if ((pathname === ROUTES.prResolveComments || pathname === ROUTES.prStartReview) && req.method === "POST") {
      const body = await req.json().catch(() => null) as PrActionRequest | null
      if (!body || typeof body.repo !== "string" || !Number.isInteger(body.number) || body.number < 1) return json({ error: "invalid PR action" }, 400)
      const linked = getPrLink(body.repo, body.number)
      if (linked && Store.exists(linked.sessionId) && (Store.summary(linked.sessionId)?.running || false)) return json({ error: "PR session is still running" }, 409)
      const state = currentPrReviews(); const pr = [...(state?.mine ?? []), ...(state?.reviewQueue ?? [])].find(x => x.repo === body.repo && x.number === body.number)
      if (!pr) return json({ error: "PR not found in review state" }, 404)
      try { return json(await startPrAction(pathname === ROUTES.prResolveComments ? "resolve" : "review", pr)) } catch (e) { return json({ error: e instanceof Error ? e.message : "PR action failed" }, 409) }
    }

    if (req.method === "GET" && pathname === ROUTES.repos) {
      return json(listRepos())
    }

    // POST /api/repos { path } -> add a folder (and make it the default), return the list.
    if (req.method === "POST" && pathname === ROUTES.repos) {
      let body: { path?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      const path = typeof body.path === "string" ? body.path.trim() : ""
      if (!path) return json({ error: "missing path" }, 400)
      try {
        const repo = addRepo(path)
        selectRepo(repo.id) // a freshly added repo becomes the default
        return json(listRepos())
      } catch (err) {
        return json({ error: (err as Error)?.message ?? String(err) }, 400)
      }
    }

    // POST /api/repos/:id/select -> persist a repo as the default for repo-less
    // session creation (preference only — never touches in-flight runs).
    // DELETE /api/repos/:id -> remove from the list.
    const repoMatch = pathname.match(/^\/api\/repos\/([^/]+?)(\/select)?$/)
    if (repoMatch) {
      const [, repoId, isSelect] = repoMatch
      if (isSelect && req.method === "POST") {
        if (!repoById(repoId!)) return json({ error: `unknown repo "${repoId}"` }, 404)
        selectRepo(repoId!)
        return json(listRepos())
      }
      if (!isSelect && req.method === "DELETE") {
        return json(removeRepo(repoId!))
      }
    }

    const instructionsMatch = pathname.match(/^\/api\/repos\/([^/]+)\/instructions$/)
    if (instructionsMatch) {
      const repo = repoById(instructionsMatch[1]!)
      if (!repo) return json({ error: `unknown repo "${instructionsMatch[1]}"` }, 404)
      if (req.method === "GET") return json({ enabled: agentsMdEnabled(repo.id) })
      if (req.method === "POST") {
        let body: { enabled?: unknown }
        try { body = (await req.json()) as typeof body } catch { return json({ error: "invalid JSON body" }, 400) }
        if (typeof body.enabled !== "boolean") return json({ error: "enabled must be boolean" }, 400)
        return json({ enabled: setAgentsMdEnabled(repo.id, body.enabled) })
      }
    }

    // GET /api/sessions/shell -> compact, cross-repository session summaries.
    // Store.listShell reads session rows only; it never materializes transcripts.
    if (req.method === "GET" && pathname === ROUTES.shellSessions) {
      return json({ sessions: shellSessions() } satisfies ShellSessionsResponse)
    }

    // GET /api/sessions/stream -> one snapshot followed by debounced state deltas.
    if (req.method === "GET" && pathname === ROUTES.sessionStream) {
      let unsubscribe: (() => void) | undefined
      let heartbeat: ReturnType<typeof setInterval> | undefined
      let debounce: ReturnType<typeof setTimeout> | undefined
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined
      const changed = new Set<string>()
      const send = (event: "snapshot" | "delta", data: unknown) => {
        controller?.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      const flush = () => {
        debounce = undefined
        const upsert: SessionSummary[] = []
        const remove: string[] = []
        for (const sessionId of changed) {
          const summary = shellSummary(sessionId)
          if (summary) upsert.push(summary)
          else remove.push(sessionId)
        }
        changed.clear()
        if (upsert.length || remove.length) send("delta", { upsert, remove } satisfies SessionDelta)
      }
      const stream = new ReadableStream<Uint8Array>({
        start(nextController) {
          controller = nextController
          // Subscribe before taking the snapshot so a mutation cannot be lost in
          // between. The listener only schedules asynchronous work, preserving
          // the snapshot as the stream's first frame.
          unsubscribe = (() => {
            const listener: ShellChangeListener = (sessionId) => {
              changed.add(sessionId)
              if (!debounce) debounce = setTimeout(flush, 250)
            }
            shellChangeListeners.add(listener)
            return () => shellChangeListeners.delete(listener)
          })()
          send("snapshot", { sessions: shellSessions(false) } satisfies ShellSessionsResponse)
          heartbeat = setInterval(() => {
            try { controller?.enqueue(encoder.encode(": ping\n\n")) } catch { /* cancel cleans up */ }
          }, 15_000)
        },
        cancel() {
          if (heartbeat) clearInterval(heartbeat)
          if (debounce) clearTimeout(debounce)
          unsubscribe?.()
          changed.clear()
        },
      })
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", ...corsHeaders(req) } })
    }

    // GET /api/sessions?repo=<id> -> ListSessionsResponse for that repo (or the
    // default one). Threads are scoped per repo so each folder has its own list.
    // Live rows only; `archived=1` returns the repo's cold (server-archived)
    // sessions instead, so clients page the two lists separately.
    if (req.method === "GET" && pathname === ROUTES.listSessions) {
      const repoId = url.searchParams.get("repo")
      const scope = url.searchParams.get("scope")
      const archived = url.searchParams.get("archived") === "1"
      if (scope !== null && scope !== "none") return json({ error: "scope must be none" }, 400)
      if (scope === "none" && (repoId || url.searchParams.has("cwd"))) return json({ error: "scope=none cannot be combined with repo or cwd" }, 400)
      if (scope === "none" && archived) return json({ error: "scope=none cannot be combined with archived" }, 400)
      const repo = repoId ? repoById(repoId) : activeRepo()
      const cwd = url.searchParams.get("cwd")
      // A repository tab means "this repo AND its linked worktrees": a
      // `/fork --worktree` child runs at <state>/worktrees/..., so an
      // exact-match list would drop it from every tab in the app. An explicit
      // `cwd` is a precise question and keeps the exact-match answer.
      const workspace = cwd ? canonicalWorkspace(cwd) : repo?.path
      const rows = scope === "none" ? Store.list(undefined, "none") : cwd || !workspace
        ? (archived ? Store.listArchived(workspace) : Store.list(workspace))
        : (archived ? Store.listArchivedByWorkspaces : Store.listByWorkspaces)(repoWorkspaceSet(workspace, (paths) => Store.worktreeWorkspacesUnder(paths)))
      const sessions = rows.map((session) => gitFieldsFor({
        ...session,
        attached: (live.get(session.sessionId)?.size ?? 0) > 0,
        running: running.has(session.sessionId),
        busy: sessionBusy(session.sessionId),
        incognito: isIncognitoSession(session.sessionId),
      }))
      return json({ sessions })
    }

    if (req.method === "GET" && pathname === ROUTES.serverInfo) {
      return json({
        workspace: canonicalWorkspace(process.env.CHUNKY_WORKSPACE || LAUNCH_WORKSPACE),
        version: process.env.CHUNKY_VERSION || serverVersion,
        ...(process.env.CHUNKY_BUILD_ID ? { buildId: process.env.CHUNKY_BUILD_ID } : {}),
        channel: managedServer ? "managed" : "dev",
      } satisfies ServerInfoResponse)
    }

    // POST /api/sessions { repoId? } -> { sessionId }. The session is PINNED to
    // the given repo's workspace at creation (default repo when omitted); every
    // run on it resolves its workspace from the session, so sessions in
    // different repos run concurrently.
    if (req.method === "POST" && pathname === ROUTES.createSession) {
      let repoId: string | undefined
      let repositoryScope: "repository" | "none" = "repository"
      try {
        const body = (await req.json().catch(() => ({}))) as { repoId?: unknown; cwd?: unknown; repositoryScope?: unknown }
        if (typeof body?.repoId === "string" && body.repoId) repoId = body.repoId
        var clientCwd = typeof body?.cwd === "string" && body.cwd ? canonicalWorkspace(body.cwd) : undefined
        if (body?.repositoryScope !== undefined && body.repositoryScope !== "default" && body.repositoryScope !== "none") return json({ error: "repositoryScope must be default or none" }, 400)
        repositoryScope = body?.repositoryScope === "none" ? "none" : "repository"
        if (repositoryScope === "none" && (body?.repoId || body?.cwd)) return json({ error: "repositoryScope=none cannot be combined with repoId or cwd" }, 400)
      } catch {
        // no/invalid body -> default repo
      }
      const repo = repositoryScope === "none" ? undefined : (repoId ? repoById(repoId) : activeRepo())
      if (repoId && !repo) return json({ error: `unknown repo "${repoId}"` }, 404)
      const sessionId = randomUUID()
      const activeMode = loadSettings().activeMode
      const mode = activeMode ? getMode(activeMode) : undefined
      if (mode?.incognito) {
        markSessionIncognito(sessionId, mode.incognito.allow)
      }
      Store.createSession(sessionId, undefined, repositoryScope === "none" ? null : (clientCwd ?? repo?.path), repositoryScope)
      if (mode?.incognito) Store.setIncognito(sessionId, mode.incognito.allow)
      // Warm FFF without delaying session creation; FileFinder's native watcher
      // keeps the index incrementally current. Its public API has no manual
      // update/rescan hook, so do not add a redundant JS watcher.
      if (repositoryScope !== "none") void getFinder(repo?.path).catch(() => {})
      return json({ sessionId, incognito: isIncognitoSession(sessionId) })
    }

    // PATCH /api/sessions/:id { title } -> rename a session. Session deletion
    // is intentionally not supported.
    const renameMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/)
    if (renameMatch && req.method === "PATCH") {
      const sessionId = renameMatch[1]
      if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      let body: { title?: unknown }
      try {
        body = (await req.json()) as typeof body
      } catch {
        return json({ error: "invalid JSON body" }, 400)
      }
      if (typeof body.title !== "string" || !body.title.trim()) {
        return json({ error: "title must not be empty" }, 400)
      }
      Store.setTitle(sessionId, body.title.trim().slice(0, 200))
      return json({ ok: true })
    }

    const queueRoute = pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)(?:\/(promote))?$/)
    if (queueRoute) {
      const [, sessionId, entryId, action] = queueRoute
      if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      if (req.method === "DELETE" && !action) {
        const removed = mutateQueue(sessionId, "cancel", entryId, {}) != null
        if (!removed) return json({ error: "unknown queue entry" }, 404)
        return json({ removed: true })
      }
      if (req.method === "POST" && action === "promote") {
        let body: PromoteQueueRequest
        try { body = await req.json() as PromoteQueueRequest } catch { return json({ error: "invalid JSON body" }, 400) }
        if (body.delivery !== "steer" && body.delivery !== "interject") return json({ error: "invalid delivery" }, 400)
        // Do not claim an entry when a retiring server cannot resubmit it.
        const retiring = refuseWhileRetiring(req)
        if (retiring) return retiring
        return json({ outcome: await promoteQueuedPrompt(sessionId, entryId, body.delivery) } satisfies PromoteQueueResult)
      }
      return new Response("not found", { status: 404, headers: corsHeaders(req) })
    }

    // Match /api/sessions/:id/(events|history|messages|interrupt|goal|ship|cache)
    const m = pathname.match(/^\/api\/sessions\/([^/]+)\/(events|history|messages|interrupt|stop-delegate|delegates|compact|goal|todos|notes|ship|cache|rewind-points|rewind|fork|agent-config)$/)
    if (m) {
      const [, sessionId, kind] = m
      // An interrupted restore may already have recreated the session row while
      // the compact index/archive still exists; always finish it idempotently.
      if (Store.isArchived(sessionId)) await rehydrateSession(sessionId)
      // Accept any session that exists on disk (enables resume across restart),
      // not just ones created in this process.
      if (!Store.exists(sessionId)) return json({ error: "unknown session" }, 404)
      if (kind === "delegates" && req.method === "GET") {
        const url = new URL(req.url)
        const timeoutRaw = url.searchParams.get("timeout_ms")
        const timeoutMs = timeoutRaw == null ? undefined : Number(timeoutRaw)
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) return json({ error: "invalid timeout_ms" }, 400)
        return json(await getDelegateStatuses(sessionId, {
          run_id: url.searchParams.get("run_id") ?? undefined,
          seat: url.searchParams.get("seat") ?? undefined,
          timeout_ms: timeoutMs,
        }))
      }

      if (kind === "agent-config" && req.method === "GET") {
        const selection = effectiveSessionSelection(sessionId)
        const mode = Store.agentConfigOf(sessionId)
        const response: SessionAgentConfigResponse = {
          selection: { provider: selection.provider, model: selection.model ?? null, effort: selection.effort ?? null, speed: selection.speed ?? null, solo: isSolo(sessionId) },
          source: mode ? "session-mode" : Store.pinnedSelectionOf(sessionId) ? "session-selection" : "global",
          activeMode: mode?.activeMode ?? null,
          advisor: effectiveAdvisorConfig(sessionId),
          review: effectiveReviewConfig(sessionId),
          sidekick: effectiveSidekickConfig(sessionId),
          sidekickSeats: effectiveSidekickSeats(sessionId),
        }
        return json(response)
      }

      if (kind === "compact" && req.method === "POST") {
        const body = await req.json().catch(() => ({})) as CompactRequest
        if (body.hint != null && typeof body.hint !== "string") return json({ error: "invalid hint" }, 400)
        requestCompaction(sessionId, body.hint)
        return json({ ok: true })
      }


      if (kind === "rewind-points" && req.method === "GET") {
        return json({ points: Store.rewindPoints(sessionId) })
      }

      if (kind === "fork" && req.method === "POST") {
        if (Store.repositoryScopeOf(sessionId) === "none") return json({ error: "a repository is required to fork this session" }, 400)
        const retiring = refuseWhileRetiring(req)
        if (retiring) return retiring
        if (isIncognitoSession(sessionId)) return json({ error: "cannot fork an incognito session" }, 403)
        let body: ForkRequest
        try { body = await req.json() as ForkRequest } catch { return json({ error: "invalid JSON body" }, 400) }
        if (body.worktree != null && typeof body.worktree !== "boolean") return json({ error: "invalid worktree" }, 400)
        if (body.directive != null && typeof body.directive !== "string") return json({ error: "invalid directive" }, 400)
        if (sessionIsBusy(sessionId)) return json({ error: "session or child thread is running" }, 409)
        const workspace = Store.workspaceOf(sessionId) ?? LAUNCH_WORKSPACE
        const childId = randomUUID()
        const snapshot = snapshotWorkspace(workspace, `refs/sessions/${sessionId}`)
        if (!snapshot) return json({ error: "could not snapshot workspace" }, 409)
        let childWorkspace = workspace
        let worktree: { path: string; branch: string } | undefined
        let commonDir = ""
        if (body.worktree) {
          const created = createForkWorktree(workspace, childId, (target) => restoreSnapshot(workspace, snapshot, target))
          if (!created) return json({ error: "could not create or restore worktree" }, 409)
          childWorkspace = created.path; worktree = { path: created.path, branch: created.branch }; commonDir = created.gitCommonDir
        }
        try {
          Store.forkSession(childId, sessionId, childWorkspace, body.worktree ? "worktree" : "normal", body.directive, worktree ? { gitCommonDir: commonDir, branch: worktree.branch } : undefined)
          const latest = Store.rewindPoints(sessionId).find((p) => p.complete)
          if (latest) {
            const point = Store.turn(sessionId, latest.turn)
            if (point?.anchorCheckpointId) cloneThreadAtCheckpoint(sessionId, childId, point.anchorCheckpointId)
          }
        } catch (err) {
          if (worktree) removeForkWorktree(workspace, childWorkspace, worktree.branch)
          return json({ error: "could not persist fork" }, 409)
        }
        if (body.directive?.trim()) {
          const turn = beginUserTurn(childId, body.directive)
          emitTo(childId, { type: "message.user", text: body.directive })
          AsyncLocalStorageProviderSingleton.getInstance().run(undefined, () => dispatchRun(childId, body.directive!, undefined, undefined, turn))
        }
        const response: ForkResponse = { sessionId: childId, workspace: childWorkspace, parentSessionId: sessionId, ...(worktree ? { worktree } : {}) }
        return json(response)
      }

      if (kind === "rewind" && req.method === "POST") {
        if (Store.repositoryScopeOf(sessionId) === "none") return json({ error: "a repository is required to rewind this session" }, 400)
        let body: RewindRequest
        try { body = await req.json() as RewindRequest } catch { return json({ error: "invalid JSON body" }, 400) }
        if (!Number.isInteger(body.turn) || body.turn < 1) return json({ error: "invalid turn" }, 400)
        // The root registry covers root runs. Child/sidekick activity is visible
        // in the persisted lifecycle markers, including child threads spawned by
        // the current root run.
        if (sessionIsBusy(sessionId)) {
          return json({ error: "session or child thread is running" }, 409)
        }
        const point = Store.turn(sessionId, body.turn)
        if (!point) return json({ error: "unknown turn" }, 409)
        if (!point.snapshotCommit || !point.anchorCheckpointId) return json({ error: "turn is incomplete or cannot be rewound" }, 409)
        const workspace = Store.workspaceOf(sessionId) ?? LAUNCH_WORKSPACE
        // Best effort only: a safety ref improves recovery, but must not make an
        // otherwise valid rewind impossible.
        snapshotWorkspace(workspace, `refs/sessions/${sessionId}-pre-rewind`)
        if (!restoreSnapshot(workspace, point.snapshotCommit)) return json({ error: "could not restore workspace snapshot" }, 409)
        Store.rewindTranscript(sessionId, body.turn, point.startEventSeq)
        rewindCheckpoints(sessionId, point.anchorCheckpointId)
        Store.clearGoal(sessionId)
        Store.clearTodos(sessionId)
        emitTo(sessionId, { type: "session.rewound", sessionId, turn: body.turn })
        return json({ sessionId, turn: body.turn })
      }

      if (kind === "history" && req.method === "GET") {
        const url = new URL(req.url)
        const rawTurns = url.searchParams.get("turns")
        const parsedTurns = rawTurns == null ? 10 : Number(rawTurns)
        if (!Number.isFinite(parsedTurns) || !Number.isInteger(parsedTurns)) {
          return json({ error: "invalid turns" }, 400)
        }
        const turns = Math.max(1, Math.min(100, parsedTurns))
        const rawBefore = url.searchParams.get("before")
        const requestedPage = rawBefore == null ? null : decodeSessionHistoryPageCursor(rawBefore)
        if (rawBefore != null && !requestedPage) return json({ error: "invalid history page cursor" }, 400)

        reconcileStaleRun(sessionId)
        // Same snapshot order as the v2 stream: lineage first, exclusive event
        // boundary second, then a bounded read that cannot include newer rows.
        const generation = Store.historyGeneration(sessionId)
        const boundary = Store.nextEventSeq(sessionId)
        if (requestedPage?.generation !== undefined && requestedPage.generation !== generation) {
          return json({ error: "history-rewritten", cursor: { generation, nextSeq: boundary } }, 409)
        }
        if (requestedPage && requestedPage.beforeSeq > boundary) {
          return json({ error: "invalid history page cursor" }, 400)
        }
        const page = requestedPage
          ? Store.historyBefore(sessionId, requestedPage.beforeSeq, turns)
          : Store.historyTail(sessionId, turns, boundary)
        const response: SessionHistoryResponse = {
          events: page.events,
          cursor: { generation, nextSeq: boundary },
          before: page.hasMore
            ? encodeSessionHistoryPageCursor({ generation, beforeSeq: page.startSeq })
            : null,
          hasMore: page.hasMore,
          firstSeq: page.events[0]?.seq ?? null,
          lastSeq: page.events.at(-1)?.seq ?? null,
        }
        return json(response)
      }

      // GET .../events -> SSE. Legacy remains byte-for-byte unchanged; stream=v2
      // uses durable sequence cursors and a buffered replay/live handoff.
      if (kind === "events" && req.method === "GET") {
        const url = new URL(req.url)
        const v2 = url.searchParams.get("stream") === "v2"
        const rawCursor = url.searchParams.get("cursor") ?? req.headers.get("Last-Event-ID")
        const requestedCursor = rawCursor == null ? null : decodeSessionEventCursor(rawCursor)
        if (v2 && rawCursor != null && !requestedCursor) return json({ error: "invalid session event cursor" }, 400)

        reconcileStaleRun(sessionId)
        let selfSubscriber: Subscriber
        let heartbeat: ReturnType<typeof setInterval> | undefined
        if (v2) {
          // Subscribe BEFORE capturing generation/boundary and before the
          // Response exists. Persistence that lands after this point is held
          // in `buffer` (buffering stays true until replay-end), so:
          //   - rows with seq <  boundary were durable when the boundary was
          //     read and are delivered exactly once by the paged replay; their
          //     buffered copies are dropped at replay-end;
          //   - rows with seq >= boundary are never read by the replay
          //     (bounded by `boundary`) and are flushed once after replay-end.
          // Nothing between capture and replay-end is lost or duplicated, and
          // a rejected request simply removes the subscriber again.
          const subscriber: V2Subscriber = { mode: "v2", controller: null, buffering: true, buffer: [] }
          selfSubscriber = subscriber
          subscribers(sessionId).add(subscriber)

          const generation = Store.historyGeneration(sessionId)
          const boundary = Store.nextEventSeq(sessionId)
          let from = requestedCursor?.nextSeq ?? 0
          let reset: SessionEventStreamFrame | null = null
          if (requestedCursor && requestedCursor.generation !== generation) {
            from = 0
            reset = { kind: "replay-reset", reason: "history-rewritten", cursor: { generation, nextSeq: 0 } }
          } else if (requestedCursor && requestedCursor.nextSeq > boundary) {
            from = 0
            reset = { kind: "replay-reset", reason: "cursor-ahead", cursor: { generation, nextSeq: 0 } }
          }

          // Preflight: a supplied cursor asks for an incremental catch-up. When
          // that range (after reset resolution) is oversized, refuse the stream
          // so the client rebuilds from the bounded history tail instead of
          // streaming the whole transcript. A missing cursor is a cold/legacy
          // rebuild and still replays everything, paged below.
          if (rawCursor != null) {
            const stats = Store.replayRangeStats(sessionId, from, boundary)
            if (replayExceedsBudget(stats, REPLAY_BUDGET)) {
              removeSubscriber(sessionId, subscriber)
              return json({
                error: "session event replay too large",
                code: "replay-too-large",
                cursor: encodeSessionEventCursor({ generation, nextSeq: boundary }),
                events: stats.events,
                bytes: stats.bytes,
              }, 400)
            }
          }

          // Paged replay driven by pull(): each pull reads one bounded page and
          // enqueues it; the stream only pulls again once the client has drained
          // what was enqueued (desiredSize > 0), which is the backpressure. No
          // sqlite statement is held open between pulls.
          let nextSeq = from
          let replayDone = false
          let closed = false
          const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
            replayDone = true
            controller.enqueue(encoder.encode(sseFrame({ kind: "replay-end", cursor: { generation, nextSeq: boundary } })))
            controller.enqueue(encoder.encode(sseFrame({ kind: "live", event: { type: "ports.changed", sessionId, ports: currentSessionPorts(sessionId) } })))

            // Events below the captured boundary were included in replay even
            // if their notification raced registration; newer events and all
            // live-only frames belong after replay-end.
            const buffered = subscriber.buffer
            subscriber.buffer = []
            for (const frame of buffered) {
              if (frame.kind === "event" && frame.seq < boundary) continue
              controller.enqueue(encoder.encode(sseFrame(frame)))
            }
            subscriber.buffering = false
            heartbeat = setInterval(() => {
              try { controller.enqueue(encoder.encode(": ping\n\n")) } catch {}
            }, 20_000)
          }
          const teardown = () => {
            if (closed) return
            closed = true
            replayDone = true
            if (heartbeat) clearInterval(heartbeat)
            heartbeat = undefined
            removeSubscriber(sessionId, subscriber)
            notifyShellSessionChanged(sessionId)
          }
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              subscriber.controller = controller
              controller.enqueue(encoder.encode(": ready\n\n"))
              if (reset) controller.enqueue(encoder.encode(sseFrame(reset)))
              notifyShellSessionChanged(sessionId)
            },
            pull(controller) {
              if (replayDone || closed) return
              // History was rewritten under a replay that had already started
              // (only possible now that replay spans multiple pulls). The rows
              // in [nextSeq, boundary) no longer mean what the captured
              // generation says, so end the stream; the client reconnects with
              // its cursor and receives a history-rewritten reset.
              if (Store.historyGeneration(sessionId) !== generation) {
                teardown()
                try { controller.close() } catch {}
                return
              }
              const rows = Store.historyRange(sessionId, nextSeq, boundary, REPLAY_PAGE_ROWS)
              for (const row of rows) {
                controller.enqueue(encoder.encode(sseFrame({
                  kind: "event",
                  seq: row.seq,
                  cursor: { generation, nextSeq: row.seq + 1 },
                  event: row.event,
                })))
              }
              if (rows.length) nextSeq = rows[rows.length - 1]!.seq + 1
              if (rows.length < REPLAY_PAGE_ROWS || nextSeq >= boundary) finish(controller)
            },
            cancel() {
              teardown()
            },
          })
          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              ...corsHeaders(req),
            },
          })
        }

        const history = Store.history(sessionId)
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const subscriber: LegacySubscriber = { mode: "legacy", controller }
            selfSubscriber = subscriber
            // Flush the response head immediately. Without a first byte a
            // client's fetch() does not resolve for a session with no history.
            controller.enqueue(encoder.encode(": ready\n\n"))
            for (const ev of history) controller.enqueue(encoder.encode(sse(ev)))
            controller.enqueue(encoder.encode(sse({ type: "ports.changed", sessionId, ports: currentSessionPorts(sessionId) })))
            subscribers(sessionId).add(subscriber)
            notifyShellSessionChanged(sessionId)
            heartbeat = setInterval(() => {
              try { controller.enqueue(encoder.encode(": ping\n\n")) } catch {}
            }, 20_000)
          },
          cancel() {
            if (heartbeat) clearInterval(heartbeat)
            removeSubscriber(sessionId, selfSubscriber)
            notifyShellSessionChanged(sessionId)
          },
        })
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            ...corsHeaders(req),
          },
        })
      }

      // GET .../cache -> CacheStatusResponse. Read-only preflight: would a send
      // right now rebuild a cold cache? Lets the TUI warn BEFORE the user sends.
      if (kind === "cache" && req.method === "GET") {
        const model = effectiveSessionSelection(sessionId).model
        const cold = model ? checkCacheCold(sessionId, model, Date.now()) : undefined
        return json({
          cold: cold ? cacheColdPayload(cold) : null,
          guardTokens: getCacheGuardTokens(),
        } satisfies CacheStatusResponse)
      }

      // POST .../messages { text, force? } -> 202, run agent in background
      if (kind === "messages" && req.method === "POST") {
        let text = ""
        let force = false
        let steer = false
        let delivery: "auto" | "queue" | "interject" | "steer" = "auto"
        let skill: string | undefined
        let images: InputImage[] | undefined
        try {
          const body = (await req.json()) as { text?: unknown; images?: unknown; force?: unknown; steer?: unknown; skill?: unknown; delivery?: unknown }
          text = typeof body?.text === "string" ? body.text : ""
          force = body?.force === true
          steer = body?.steer === true
          if (body?.delivery === "queue" || body?.delivery === "interject" || body?.delivery === "steer") delivery = body.delivery
          if (steer) delivery = "steer"
          skill = typeof body?.skill === "string" ? body.skill.trim() : undefined
          if (Array.isArray(body?.images)) {
            const validImages = body.images.filter(
              (i): i is { base64: string; mediaType: string } =>
                !!i && typeof i.base64 === "string" && typeof i.mediaType === "string",
            )
            images = validImages.map((image) => saveAttachment(sessionId, image.base64, image.mediaType))
          }
        } catch {
          return json({ error: "invalid JSON body" }, 400)
        }
        if (!text && !(images && images.length)) return json({ error: "missing text or image" }, 400)
        const visibleText = text
        if (skill) {
          const loaded = loadSkill(Store.workspaceOf(sessionId) ?? homedir(), skill, sessionId, true)
          if ("error" in loaded) return json({ error: `skill selection failed: ${loaded.error}` }, 400)
          text = `<skill-context name="${loaded.name}">\n${loaded.body}\n</skill-context>\n\n${text}`
        }

        return await deliverMessage(req, sessionId, text, visibleText, images, delivery, force)
      }

      // POST .../interrupt -> abort the session's in-flight turn (Esc).
      if (kind === "interrupt" && req.method === "POST") {
        const ac = running.get(sessionId)
        if (ac) ac.abort()
        else reconcileStaleRun(sessionId)
        cancelSecretRequests(sessionId)
        interjections.delete(sessionId)
        return new Response(null, { status: 202, headers: corsHeaders(req) })
      }

      // POST .../stop-delegate -> cancel a live sidekick or detached spawn.
      // Does NOT abort the lead turn.
      if (kind === "stop-delegate" && req.method === "POST") {
        let body: StopDelegateRequest = {}
        try { body = await req.json().catch(() => ({})) as StopDelegateRequest } catch { return json({ error: "invalid JSON body" }, 400) }
        if (body.runId != null && typeof body.runId !== "string") return json({ error: "invalid runId" }, 400)
        if (body.seat != null && typeof body.seat !== "string") return json({ error: "invalid seat" }, 400)
        const result: StopDelegateResponse = await stopDelegate(sessionId, { runId: body.runId, seat: body.seat }, "user")
        const status = result.outcome === "not-found" ? 404 : result.outcome === "ambiguous" ? 409 : 200
        return json(result, status)
      }

      // POST .../ship -> 202. Inject the handoff prompt into THIS session: its
      // model distills a brief from the conversation and calls ship_goal, which
      // creates + starts the fresh workflows-mode goal session. The prompt is
      // hidden (like a goal kickoff) — the user sees the brief being written.
      if (kind === "ship" && req.method === "POST") {
        if (Store.repositoryScopeOf(sessionId) === "none") return json({ error: "a repository is required to ship this session" }, 400)
        const retiring = refuseWhileRetiring(req)
        if (retiring) return retiring
        let notes: string | undefined
        try {
          const body = (await req.json().catch(() => ({}))) as ShipRequest
          if (typeof body?.notes === "string" && body.notes.trim()) notes = body.notes
        } catch {
          // no/invalid body -> no notes
        }
        dispatchRun(sessionId, shipHandoffPrompt(notes))
        return new Response(null, { status: 202, headers: corsHeaders(req) })
      }

      // .../goal — GET the current goal, or POST to set / pause / resume / clear it.
      if (kind === "goal") {
        // GET -> { goal: GoalSnapshot | null }
        if (req.method === "GET") {
          const goal = Store.getGoal(sessionId)
          return json({ goal: goal ? toSnapshot(goal) : null })
        }

        // POST GoalRequest -> { goal: GoalSnapshot | null }
        if (req.method === "POST") {
          let body: GoalRequest
          try {
            body = (await req.json()) as GoalRequest
          } catch {
            return json({ error: "invalid JSON body" }, 400)
          }

          // Set a new objective and immediately start working toward it.
          if (usageHoldFor(sessionId) && ((typeof body.objective === "string" && body.objective.trim()) || body.action === "resume")) {
            return json({ error: "Resume or cancel the usage hold before starting a goal." }, 409)
          }
          if (typeof body.objective === "string" && body.objective.trim()) {
            const now = Date.now()
            const maxTurns =
              typeof body.maxTurns === "number" && Number.isFinite(body.maxTurns) && body.maxTurns > 0
                ? Math.floor(body.maxTurns)
                : DEFAULT_MAX_TURNS
            const mode = body.mode === "workflows" ? "workflows" : "direct"
            const goal: Goal = {
              sessionId,
              objective: body.objective.trim(),
              status: "active",
              mode,
              createdAt: now,
              updatedAt: now,
              turns: 0,
              maxTurns,
            }
            const retiringForGoal = refuseWhileRetiring(req)
            if (retiringForGoal) return retiringForGoal
            Store.putGoal(goal)
            emitTo(sessionId, {
              type: "goal.update",
              sessionId,
              goal: toSnapshot(goal),
              message: `◎ Goal set${mode === "workflows" ? " (orchestrator)" : ""} — ${firstLine(goal.objective)}`,
            })
            dispatchRun(sessionId, goalKickoffPrompt(goal))
            return json({ goal: toSnapshot(goal) })
          }

          // Lifecycle actions on an existing goal.
          if (body.action === "pause") {
            running.get(sessionId)?.abort() // stop the in-flight turn; the loop halts
            cancelSecretRequests(sessionId)
            const paused = Store.updateGoal(sessionId, { status: "paused" })
            if (paused) {
              emitTo(sessionId, { type: "goal.update", sessionId, goal: toSnapshot(paused), message: "⏸ Goal paused." })
            }
            cancelUsageHold(sessionId)
            return json({ goal: paused ? toSnapshot(paused) : null })
          }
          if (body.action === "resume") {
            const existing = Store.getGoal(sessionId)
            if (!existing) return json({ error: "no goal to resume" }, 400)
            const retiringForResume = refuseWhileRetiring(req)
            if (retiringForResume) return retiringForResume
            // Resume grants a fresh turn budget and dispatches a new run.
            const resumed = Store.updateGoal(sessionId, { status: "active", turns: 0 })!
            emitTo(sessionId, {
              type: "goal.update",
              sessionId,
              goal: toSnapshot(resumed),
              message: `▶ Goal resumed — ${firstLine(resumed.objective)}`,
            })
            dispatchRun(sessionId, goalKickoffPrompt(resumed))
            return json({ goal: toSnapshot(resumed) })
          }
          if (body.action === "clear") {
            running.get(sessionId)?.abort()
            cancelSecretRequests(sessionId)
            Store.clearGoal(sessionId)
            cancelUsageHold(sessionId)
            emitTo(sessionId, { type: "goal.update", sessionId, goal: null, message: "Goal cleared." })
            return json({ goal: null })
          }

          return json({ error: "missing objective or action" }, 400)
        }
      }
      if (kind === "todos" && req.method === "GET") return json(Store.getTodos(sessionId))
      if (kind === "notes" && req.method === "GET") return json(Store.listNotes(sessionId).map((note) => ({ ...note, text: Store.getNote(sessionId, note.threadId, note.path) ?? "" })))
    }

    return new Response("not found", { status: 404, headers: corsHeaders(req) })
  },
})))

const discoveryRecord = process.env.CHUNKY_DISCOVERY_RECORD
const ownershipId = process.env.CHUNKY_SERVER_ID
let stopVersionStalenessPoller: (() => void) | undefined
const cleanupDiscovery = () => {
  if (discoveryRecord && ownershipId) removeDiscoveryRecordIfOwned(discoveryRecord, ownershipId)
}
/** Finish retirement: nothing is in flight (or the drain timed out), so let go
 *  of the registration and exit through the normal shutdown path. */
function finishRetirement(): void {
  cleanupDiscovery()
  relayUplink?.stop()
  relayUplink = undefined
  server.stop(true)
  process.exitCode = 0
  void shutdownServer("SIGTERM")
}

/**
 * A successor claimed this workspace's registration (the launcher deleted or
 * replaced our discovery record). Retire gracefully: refuse new turns, let the
 * in-flight ones finish while their clients keep streaming, and only abort
 * after the drain timeout.
 */
function beginRetirement(reason: string): void {
  if (!drain.begin()) return
  stopVersionStalenessPoller?.()
  console.log(`[@chunky/server] ${reason}; draining ${running.size} in-flight run(s) before exit`)
  const tick = () => {
    const done = drainStep(drain, {
      runningCount: () => running.size,
      abortAll: () => { for (const controller of running.values()) controller.abort() },
      finish: finishRetirement,
      log: (message) => console.warn(`[@chunky/server] ${message}`),
    })
    if (done) clearInterval(timer)
  }
  const timer = setInterval(tick, DRAIN_POLL_MS)
  timer.unref?.()
  // An idle server retires immediately instead of waiting out the first tick.
  tick()
}

const stopOwnershipPoller = discoveryRecord && ownershipId
  ? startOwnershipPoller(discoveryRecord, ownershipId, () => {
      beginRetirement("this server's registration was taken over by a newer build")
    }, Number(process.env.CHUNKY_OWNERSHIP_POLL_MS) || undefined)
  : undefined
onStaleRuntime(() => {
  beginRetirement("the runtime under this server was replaced; agent binaries are missing")
})
const startupVersion = process.env.CHUNKY_VERSION
if (startupVersion) {
  const intervalMs = Number(process.env.CHUNKY_OWNERSHIP_POLL_MS) || 10_000
  const timer = setInterval(() => {
    checkInstalledVersion(startupVersion, installedVersion, (replacement) => {
      beginRetirement(`the installed runtime was updated on disk (v${startupVersion} -> v${replacement})`)
    })
  }, intervalMs)
  timer.unref?.()
  stopVersionStalenessPoller = () => clearInterval(timer)
}
const runArchiveSweep = () => void sweepArchives(Date.now(), new Set([...running.keys(), ...listUsageHolds().map((hold) => hold.sessionId)])).catch((error) => console.warn(`[archive] sweep failed: ${(error as Error).message}`))
// Delay the boot sweep so its full event scan does not compete with client startup.
const archiveBootSweep = setTimeout(runArchiveSweep, ARCHIVE_BOOT_SWEEP_DELAY_MS)
archiveBootSweep.unref()
const archiveSweepTimer = setInterval(runArchiveSweep, ARCHIVE_SWEEP_MS)
archiveSweepTimer.unref()
startResourceWatch({
  context: () => {
    const tasks = liveTaskTotals()
    return {
      activeSessions: Store.list().length,
      liveTasks: tasks.tasks + tasks.monitors,
      liveDelegates: liveDelegateCount(),
    }
  },
})
const shutdown = () => {
  stopResourceWatch()
  clearTimeout(archiveBootSweep)
  clearInterval(archiveSweepTimer)
  stopOwnershipPoller?.()
  stopVersionStalenessPoller?.()
  cleanupDiscovery()
  for (const controller of running.values()) controller.abort()
  relayUplink?.stop()
  relayUplink = undefined
  stopPersonaScheduler()
  stopSnoozeScheduler()
  stopScheduleScheduler()
  stopUsageHoldRecovery()
  shutdownHarnesses()
  server.stop(true)
}
process.once("SIGTERM", shutdown)
process.once("SIGINT", shutdown)

setMcpBaseUrl(`http://127.0.0.1:${server.port}`)
installOrchestrationNotifier((sessionId) => notifyShellSessionChanged(sessionId))
rearmSecretFileExpiry()
startUsageHoldRecovery({
  onResumed: trackResumedTask,
  onCancelled(sessionId) {
    const task = Tasks.forChild(sessionId)
    if (task?.status === "running") void cancelTask(task.taskId, "usage hold cancelled")
    drainQueue(sessionId)
    drainPromptQueue(sessionId)
  },
})
try { reconcileOrphanedTasks() } catch (err) { console.warn("[@chunky/server] task reconcile failed", err) }
try { reconcileOrphanedRequests() } catch (err) { console.warn("[@chunky/server] request reconcile failed", err) }
startPersonaScheduler()
startSnoozeScheduler()
startScheduleScheduler(`http://127.0.0.1:${server.port}`, () => drain.draining)

console.log(
  `[@chunky/server] listening on http://localhost:${server.port} (provider=${activeProviderId()})`,
)

// Pre-warm the worktree cache for every registered repository, off the startup
// path: the first session list then already carries repo/branch fields instead
// of rendering flat until its background resolves land.
setTimeout(() => {
  try {
    for (const repo of listRepos().repos) worktreeResolver.warm(repo.path)
  } catch {
    // Decoration only; a broken registry read must not affect startup.
  }
}, 0)

if (serverLeases) {
  const retirement = setInterval(() => {
    if (hasLiveSubscribers() || running.size > 0 || shuttingDown || !serverLeases.shouldRetire()) return
    const recordPath = process.env.CHUNKY_DISCOVERY_RECORD
    const nonce = process.env.CHUNKY_SERVER_NONCE
    if (recordPath && nonce) removeDiscoveryRecordIfOwned(recordPath, nonce)
    clearInterval(retirement)
    void shutdownServer("SIGTERM")
  }, 5_000)
  retirement.unref()
}

// Relay uplink: when this computer has been paired (`bun run pair` wrote
// relay.json), dial out to the relay so paired phones can reach this server —
// E2E-encrypted, the relay only ever sees ciphertext. CHUNKY_RELAY=0 skips
// the uplink for a boot without unpairing.
if (process.env.CHUNKY_RELAY !== "0") {
  const relayConfig = loadRelayConfig()
  if (relayConfig) {
    relayUplink = startUplink({
      config: relayConfig,
      localBaseUrl: `http://127.0.0.1:${server.port}`,
      log: (s) => console.log(`[relay] ${s}`),
    })
  }
}
