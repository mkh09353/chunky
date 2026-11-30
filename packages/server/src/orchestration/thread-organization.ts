import type { AgentEvent, ThreadOrganization, ThreadOrganizeInput } from "@chunky/protocol"
import { Store } from "../store.ts"
import { retrySqliteTransaction } from "../sqlite.ts"
import { busInstalled, emitLiveToSession } from "../session-bus.ts"
import { orchestrationDb, Tasks } from "./db.ts"
import { notifyOrchestrationChange } from "./routes.ts"

const db = orchestrationDb()
db.exec(`
  CREATE TABLE IF NOT EXISTS thread_organization (
    session_id TEXT PRIMARY KEY,
    pinned INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER,
    snoozed_until INTEGER,
    unread INTEGER NOT NULL DEFAULT 0,
    user_archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS thread_organization_snoozed ON thread_organization(snoozed_until)
    WHERE snoozed_until IS NOT NULL;
`)

type Row = {
  pinned: number
  settled_at: number | null
  snoozed_until: number | null
  unread: number
  user_archived: number
}

const privateRows = new Map<string, ThreadOrganization>()
const getRow = db.query<Row, [string]>("SELECT * FROM thread_organization WHERE session_id=?")
const nextSnooze = db.query<{ snoozed_until: number }, []>(
  "SELECT snoozed_until FROM thread_organization WHERE snoozed_until IS NOT NULL ORDER BY snoozed_until LIMIT 1",
)
const expireSnoozes = db.query<{ session_id: string }, [number]>(
  "UPDATE thread_organization SET snoozed_until=NULL WHERE snoozed_until<=? RETURNING session_id",
)

function read(sessionId: string, incognito = Store.incognitoOf(sessionId).incognito): ThreadOrganization {
  if (incognito) {
    return privateRows.get(sessionId) ?? { pinned: false, unread: false, userArchived: false }
  }
  const row = getRow.get(sessionId)
  return {
    pinned: !!row?.pinned,
    ...(row?.settled_at != null ? { settledAt: row.settled_at } : {}),
    ...(row?.snoozed_until != null ? { snoozedUntil: row.snoozed_until } : {}),
    unread: !!row?.unread,
    userArchived: !!row?.user_archived,
  }
}

export function threadOrganization(sessionId: string): ThreadOrganization {
  const { snoozedUntil, ...rest } = read(sessionId)
  return snoozedUntil && snoozedUntil > Date.now() ? { ...rest, snoozedUntil } : rest
}

function changed(sessionId: string): void {
  notifyOrchestrationChange(sessionId)
  if (busInstalled()) emitLiveToSession(sessionId, {
    type: "thread.organization", sessionId, organization: threadOrganization(sessionId),
  })
}

export function canOrganizeThread(caller: string, target: string): boolean {
  return caller === target || Tasks.forChild(target)?.parentSessionId === caller
}

function applyAction(next: ThreadOrganization, input: ThreadOrganizeInput): void {
  switch (input.action) {
    case "pin": next.pinned = true; break
    case "unpin": next.pinned = false; break
    case "settle": next.settledAt ??= Date.now(); break
    case "unsettle": delete next.settledAt; break
    case "snooze": {
      const time = Date.parse(input.snoozedUntil ?? "")
      if (!Number.isFinite(time) || time <= Date.now()) throw new Error("snoozedUntil must be a future ISO date and time")
      next.snoozedUntil = time
      break
    }
    case "unsnooze": delete next.snoozedUntil; break
    case "archive": next.userArchived = true; break
    case "unarchive": next.userArchived = false; break
    case "mark_unread": next.unread = true; break
    case "mark_read": next.unread = false; break
  }

}

export function organizeThread(sessionId: string, input: ThreadOrganizeInput): ThreadOrganization {
  const incognito = Store.incognitoOf(sessionId).incognito
  const update = () => {
    const before = read(sessionId, incognito)
    const next = { ...before }
    applyAction(next, input)
    if (before.pinned === next.pinned && before.unread === next.unread && before.userArchived === next.userArchived &&
      before.settledAt === next.settledAt && before.snoozedUntil === next.snoozedUntil) return null
    if (incognito) privateRows.set(sessionId, next)
    else db.query(`
      INSERT INTO thread_organization (session_id, pinned, settled_at, snoozed_until, unread, user_archived)
      VALUES (?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
        pinned=excluded.pinned, settled_at=excluded.settled_at, snoozed_until=excluded.snoozed_until,
        unread=excluded.unread, user_archived=excluded.user_archived
    `).run(sessionId, Number(next.pinned), next.settledAt ?? null, next.snoozedUntil ?? null, Number(next.unread), Number(next.userArchived))
    return { snoozeChanged: before.snoozedUntil !== next.snoozedUntil }
  }
  const result = incognito ? update() : retrySqliteTransaction(db, update)
  if (result) {
    changed(sessionId)
    if (result.snoozeChanged) armSnoozeTimer()
  }
  return threadOrganization(sessionId)
}

export function noteThreadActivity(sessionId: string, kind: "activity" | "finish"): void {
  try {
    if (Store.exists(sessionId)) organizeThread(sessionId, { action: kind === "finish" ? "mark_unread" : "unsettle" })
  } catch (err) {
    console.warn("[lifecycle] could not update thread activity", err)
  }
}

export function noteOrganizationEvent(sessionId: string, event: AgentEvent): void {
  // The HITL feature publishes request.update when a request is first pending.
  const request = event as { type: string; request?: { status: string } }
  if ((request.type === "request.update" && request.request?.status === "pending") ||
    (event.type === "persona.update" && event.update.kind === "question") ||
    (event.type === "task.update" && event.task.parentSessionId === sessionId && event.task.status !== "running")) {
    noteThreadActivity(sessionId, "activity")
  }
}

let snoozeTimer: ReturnType<typeof setTimeout> | undefined
let snoozesRunning = false

function armSnoozeTimer(): void {
  clearTimeout(snoozeTimer)
  if (!snoozesRunning) return
  let next = nextSnooze.get()?.snoozed_until ?? Infinity
  for (const row of privateRows.values()) next = Math.min(next, row.snoozedUntil ?? Infinity)
  snoozeTimer = setTimeout(sweepSnoozes, Math.min(60_000, Math.max(0, next - Date.now())))
  snoozeTimer.unref()
}

function sweepSnoozes(): void {
  try {
    const now = Date.now()
    for (const { session_id } of expireSnoozes.all(now)) changed(session_id)
    for (const [id, state] of privateRows) {
      if (state.snoozedUntil !== undefined && state.snoozedUntil <= now) {
        delete state.snoozedUntil
        changed(id)
      }
    }
    armSnoozeTimer()
  } catch (err) {
    console.warn("[lifecycle] snooze sweep failed", err)
    snoozeTimer = setTimeout(sweepSnoozes, 60_000)
    snoozeTimer.unref()
  }
}

export function startSnoozeScheduler(): void {
  snoozesRunning = true
  sweepSnoozes()
}

export function stopSnoozeScheduler(): void {
  snoozesRunning = false
  clearTimeout(snoozeTimer)
}
