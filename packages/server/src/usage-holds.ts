import type { UsageHold } from "@chunky/protocol"
import { goalContinuationPrompt, toSnapshot } from "./goal.ts"
import { isIncognitoSession } from "./incognito.ts"
import { orchestrationDb } from "./orchestration/db.ts"
import type { AgentSelection } from "./providers/registry.ts"
import { busInstalled, deliverToSession, emitToSession, prepareSession, sessionIsRunning } from "./session-bus.ts"
import { Store } from "./store.ts"
import { parseUsageResetAt } from "./usage-limit.ts"

interface HoldRow extends UsageHold { prompt: string; resuming: number }

const backoffMinutes = [5, 15, 30, 60, 120]
const continuation = "You were paused by a provider usage limit. Continue where you left off."
const db = orchestrationDb()
db.exec(`
  CREATE TABLE IF NOT EXISTS usage_holds (
    sessionId TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    reason TEXT NOT NULL,
    resumeAt INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    prompt TEXT NOT NULL,
    resuming INTEGER NOT NULL DEFAULT 0
  )
`)

const timers = new Map<string, ReturnType<typeof setTimeout>>()
const preparing = new Set<string>()
let onResumed: (sessionId: string, done: Promise<void>) => void = () => {}
let onCancelled: (sessionId: string) => void = () => {}

function getRow(sessionId: string): HoldRow | null {
  return db.query<HoldRow, [string]>("SELECT * FROM usage_holds WHERE sessionId=?").get(sessionId)
}

function publicHold({ sessionId, provider, reason, resumeAt, attempts }: HoldRow): UsageHold {
  return { sessionId, provider, reason, resumeAt, attempts }
}

export function usageHoldFor(sessionId: string): UsageHold | null {
  const row = getRow(sessionId)
  return row && !row.resuming ? publicHold(row) : null
}

export function listUsageHolds(): UsageHold[] {
  return db.query<HoldRow, []>("SELECT * FROM usage_holds WHERE resuming=0 ORDER BY resumeAt").all().map(publicHold)
}

function clearTimer(sessionId: string): void {
  clearTimeout(timers.get(sessionId))
  timers.delete(sessionId)
}

function arm(sessionId: string, resumeAt: number): void {
  clearTimer(sessionId)
  const delay = Math.min(Math.max(resumeAt - Date.now(), 0), 2 ** 31 - 1)
  const timer = setTimeout(() => {
    timers.delete(sessionId)
    if (Date.now() < resumeAt) arm(sessionId, resumeAt)
    else void resumeUsageHold(sessionId).catch(() => {
      if (usageHoldFor(sessionId)) arm(sessionId, Date.now() + 60_000)
    })
  }, delay)
  timer.unref()
  timers.set(sessionId, timer)
}

async function quotaResetAt(selection: AgentSelection, now: number): Promise<number | undefined> {
  const provider = selection.provider === "claude-code" ? "anthropic"
    : selection.provider === "codex-cli" ? "codex" : selection.provider
  if (provider !== "anthropic" && provider !== "codex") return
  const { providerQuotas } = await import("./provider-quotas.ts")
  const quota = (await providerQuotas()).providers.find((row) => row.provider === provider)
  const applicable = quota?.windows.filter((window) => window.resetAt != null &&
    window.resetAt > now && (!window.model || window.model === selection.model)) ?? []
  const exhausted = applicable.filter((window) => (window.usedPercent ?? 0) >= 100)
  const resets = (exhausted.length ? exhausted : applicable).map((window) => window.resetAt!)
  if (resets.length) return exhausted.length ? Math.max(...resets) : Math.min(...resets)
}

export async function beginUsageHold(
  sessionId: string,
  selection: AgentSelection,
  message: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Incognito sessions cannot write durable recovery state.
  if (!busInstalled() || isIncognitoSession(sessionId)) return false
  const previous = getRow(sessionId)
  if (previous && !previous.resuming) return true
  const attempts = previous?.provider === selection.provider ? previous.attempts + 1 : 1
  const backoff = backoffMinutes[attempts - 1]
  if (backoff === undefined) return false
  const now = Date.now()
  let resetAt = parseUsageResetAt(message, now)
  if (!resetAt) {
    try { resetAt = await quotaResetAt(selection, now) } catch { /* fall back to backoff */ }
  }
  if (signal?.aborted || !Store.exists(sessionId)) return false
  const resumeAt = resetAt && resetAt > Date.now() ? resetAt : Date.now() + backoff * 60_000
  const reason = "Provider usage or rate limit reached."
  const goal = Store.getGoal(sessionId)
  const prompt = goal?.status === "active" ? `${continuation}\n\n${goalContinuationPrompt(goal)}` : continuation
  db.query(`INSERT INTO usage_holds (sessionId, provider, reason, resumeAt, attempts, prompt, resuming)
    VALUES (?,?,?,?,?,?,0)
    ON CONFLICT(sessionId) DO UPDATE SET provider=excluded.provider, reason=excluded.reason,
    resumeAt=excluded.resumeAt, attempts=excluded.attempts, prompt=excluded.prompt, resuming=0`)
    .run(sessionId, selection.provider, reason, resumeAt, attempts, prompt)
  arm(sessionId, resumeAt)
  emitToSession(sessionId, { type: "usage.hold", sessionId, provider: selection.provider, reason, resumeAt, attempts })
  return true
}

export async function resumeUsageHold(sessionId: string): Promise<boolean> {
  if (!usageHoldFor(sessionId)) return false
  if (preparing.has(sessionId)) return true
  if (sessionIsRunning(sessionId)) {
    arm(sessionId, Date.now() + 500)
    return true
  }
  preparing.add(sessionId)
  try {
    const ready = await prepareSession(sessionId)
    const row = getRow(sessionId)
    if (!row || row.resuming) return false
    if (!ready) {
      db.query("DELETE FROM usage_holds WHERE sessionId=?").run(sessionId)
      clearTimer(sessionId)
      return false
    }
    if (sessionIsRunning(sessionId)) {
      arm(sessionId, Date.now() + 500)
      return true
    }
    if (!db.query("UPDATE usage_holds SET resuming=1 WHERE sessionId=? AND resuming=0").run(sessionId).changes) return false
    let done: Promise<void>
    try {
      done = deliverToSession(sessionId, { prompt: row.prompt, shown: continuation, from: "usage recovery" }, { priority: true }).done
    } catch (error) {
      db.query("UPDATE usage_holds SET resuming=0 WHERE sessionId=?").run(sessionId)
      arm(sessionId, Date.now() + 60_000)
      throw error
    }
    clearTimer(sessionId)
    void done.then(() => {
      db.query("DELETE FROM usage_holds WHERE sessionId=? AND resuming=1 AND attempts=?").run(sessionId, row.attempts)
    })
    onResumed(sessionId, done)
    emitToSession(sessionId, { type: "usage.resumed", sessionId })
    return true
  } finally {
    preparing.delete(sessionId)
  }
}

export function cancelUsageHold(sessionId: string): boolean {
  const { changes } = db.query("DELETE FROM usage_holds WHERE sessionId=? AND resuming=0").run(sessionId)
  if (!changes) return false
  clearTimer(sessionId)
  emitToSession(sessionId, { type: "usage.hold_cancelled", sessionId })
  if (Store.getGoal(sessionId)?.status === "active") {
    const goal = Store.updateGoal(sessionId, { status: "paused" })
    if (goal) emitToSession(sessionId, { type: "goal.update", sessionId, goal: toSnapshot(goal), message: "⏸ Goal paused after cancelling the usage hold." })
  }
  onCancelled(sessionId)
  return true
}

export function startUsageHoldRecovery(callbacks: {
  onResumed: typeof onResumed
  onCancelled: typeof onCancelled
}): void {
  onResumed = callbacks.onResumed
  onCancelled = callbacks.onCancelled
  db.query("UPDATE usage_holds SET resuming=0 WHERE resuming=1").run()
  for (const hold of listUsageHolds()) arm(hold.sessionId, hold.resumeAt)
}

export function stopUsageHoldRecovery(): void {
  for (const sessionId of timers.keys()) clearTimer(sessionId)
}
