import { randomBytes, randomUUID } from "node:crypto"
import type { ScheduledTask, ScheduledTarget, ScheduledTaskInput } from "@chunky/protocol"
import { Store } from "../store.ts"
import { deliverToSession, prepareSession } from "../session-bus.ts"
import { retrySqliteBusy, retrySqliteTransaction } from "../sqlite.ts"
import { orchestrationDb } from "./db.ts"
import { nextScheduledRun } from "./next-scheduled-run.ts"
import { delegateTask } from "./tasks.ts"
import { canOrganizeThread } from "./thread-organization.ts"

const db = orchestrationDb()
db.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    schedule TEXT NOT NULL,
    target TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_status TEXT NOT NULL DEFAULT 'never',
    last_session_id TEXT,
    run_id TEXT,
    run_pid INTEGER,
    webhook_token TEXT UNIQUE,
    created_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(next_run_at)
    WHERE enabled=1 AND last_status!='running';
  CREATE TABLE IF NOT EXISTS scheduled_webhook_deliveries (
    task_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    run_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, fingerprint)
  );
`)

type Row = {
  id: string; title: string; prompt: string; schedule: string; target: string; enabled: number
  next_run_at: number | null; last_run_at: number | null; last_status: ScheduledTask["lastStatus"]
  last_session_id: string | null; webhook_token: string | null; created_by: string | null; created_at: number
}

type StoredTask = Omit<ScheduledTask, "webhookUrl" | "webhookSigned"> & { webhookToken: string | null }

export class ScheduleError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

function decode(row: Row): StoredTask {
  return {
    id: row.id, title: row.title, prompt: row.prompt, schedule: JSON.parse(row.schedule), target: JSON.parse(row.target),
    enabled: !!row.enabled, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, lastStatus: row.last_status,
    lastSessionId: row.last_session_id, webhookToken: row.webhook_token, createdBy: row.created_by, createdAt: row.created_at,
  }
}

export function getScheduledTask(id: string, caller: string | null): StoredTask {
  const row = db.query<Row, [string]>("SELECT * FROM scheduled_tasks WHERE id=?").get(id)
  if (!row || (caller !== null && row.created_by !== caller)) throw new ScheduleError("Unknown scheduled task", 404)
  return decode(row)
}

export function getWebhookTask(token: string): StoredTask | null {
  const row = db.query<Row, [string]>("SELECT * FROM scheduled_tasks WHERE webhook_token=? AND enabled=1").get(token)
  return row ? decode(row) : null
}

export function listScheduledTasks(caller: string | null): StoredTask[] {
  const rows = caller
    ? db.query<Row, [string]>("SELECT * FROM scheduled_tasks WHERE created_by=? ORDER BY created_at DESC").all(caller)
    : db.query<Row, []>("SELECT * FROM scheduled_tasks ORDER BY created_at DESC").all()
  return rows.map(decode)
}

let baseUrl = ""
let isRetiring = () => false

export function publicScheduledTask(task: StoredTask, origin?: string): ScheduledTask {
  const { webhookToken, ...out } = task
  if (out.schedule.type === "webhook") {
    const { secret, ...schedule } = out.schedule
    out.schedule = schedule
    return {
      ...out,
      webhookSigned: !!secret,
      ...(origin !== undefined && webhookToken ? { webhookUrl: `${origin || baseUrl}/hooks/${webhookToken}` } : {}),
    }
  }
  return out
}

function validateTarget(target: ScheduledTarget, caller: string | null): void {
  if (target.mode !== "bound") return
  if (caller && !canOrganizeThread(caller, target.sessionId)) {
    throw new ScheduleError("Bind scheduled work to this thread or one of your own delegated children", 403)
  }
  const summary = Store.summary(target.sessionId)
  if (!summary) throw new ScheduleError("Unknown target thread", 404)
  if (summary.incognito) throw new ScheduleError("Incognito threads cannot be bound to a durable schedule")
}

export function saveScheduledTask(id: string | undefined, input: Partial<ScheduledTaskInput>, caller: string | null): StoredTask {
  const saved = retrySqliteTransaction(db, () => {
    const old = id ? getScheduledTask(id, caller) : null
    const title = input.title ?? old?.title
    const prompt = input.prompt ?? old?.prompt
    let schedule = input.schedule ?? old?.schedule
    const target = input.target ?? old?.target
    if (!title || !prompt || !schedule || !target) throw new ScheduleError("title, prompt, schedule and target are required")
    if (!old || input.target) validateTarget(target, caller)
    if (schedule.type === "webhook" && schedule.secret === undefined && old?.schedule.type === "webhook") {
      schedule = { ...schedule, secret: old.schedule.secret }
    }
    const enabled = input.enabled ?? old?.enabled ?? true
    const now = Date.now()
    let nextRunAt = old?.nextRunAt ?? null
    if (!old || old.enabled !== enabled || JSON.stringify(old.schedule) !== JSON.stringify(schedule)) {
      nextRunAt = enabled ? nextScheduledRun(schedule, now) : null
      if (enabled && schedule.type !== "webhook" && nextRunAt === null) {
        throw new ScheduleError(schedule.type === "once" ? "runAt must be in the future" : "Schedule has no valid next run")
      }
    }
    const taskId = old?.id ?? randomUUID()
    const webhookToken = schedule.type === "webhook" ? old?.webhookToken ?? randomBytes(32).toString("base64url") : null
    db.query(`
      INSERT INTO scheduled_tasks (id, title, prompt, schedule, target, enabled, next_run_at, webhook_token, created_by, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, prompt=excluded.prompt, schedule=excluded.schedule,
        target=excluded.target, enabled=excluded.enabled, next_run_at=excluded.next_run_at, webhook_token=excluded.webhook_token
    `).run(taskId, title, prompt, JSON.stringify(schedule), JSON.stringify(target), Number(enabled), nextRunAt, webhookToken, caller, now)
    if (old?.webhookToken && !webhookToken) db.query("DELETE FROM scheduled_webhook_deliveries WHERE task_id=?").run(taskId)
    return getScheduledTask(taskId, caller)
  })
  armTimer()
  return saved
}

export function deleteScheduledTask(id: string, caller: string | null): void {
  retrySqliteTransaction(db, () => {
    getScheduledTask(id, caller)
    db.query("DELETE FROM scheduled_webhook_deliveries WHERE task_id=?").run(id)
    db.query("DELETE FROM scheduled_tasks WHERE id=?").run(id)
  })
  armTimer()
}

type Trigger = { kind: "manual" } | { kind: "timer" } | {
  kind: "webhook"
  token: string
  verifiedSecret?: string | null
  template: (prompt: string) => string
  fingerprint: string
}

export function runScheduledTask(id: string, caller: string | null, trigger: Trigger = { kind: "manual" }): { runId: string; duplicate?: true } {
  if (isRetiring()) throw new ScheduleError("Server is retiring", 503)
  const now = Date.now()
  const claim = retrySqliteTransaction(db, () => {
    const task = getScheduledTask(id, caller)
    if (trigger.kind === "timer" && (!task.enabled || task.nextRunAt === null || task.nextRunAt > now)) {
      throw new ScheduleError("Task is no longer due", 409)
    }
    let expiresAt: number | null = null
    if (trigger.kind === "webhook") {
      if (!task.enabled || task.webhookToken !== trigger.token || task.schedule.type !== "webhook") {
        throw new ScheduleError("Unknown webhook", 404)
      }
      if ((task.schedule.secret ?? null) !== (trigger.verifiedSecret ?? null)) {
        throw new ScheduleError("Webhook signature rejected", 401)
      }
      if (task.schedule.dedupeSeconds) {
        expiresAt = now + task.schedule.dedupeSeconds * 1000
        const existing = db.query<{ run_id: string }, [string, string, number]>(`
          SELECT run_id FROM scheduled_webhook_deliveries WHERE task_id=? AND fingerprint=? AND expires_at>?
        `).get(id, trigger.fingerprint, now)
        if (existing) return { runId: existing.run_id, duplicate: true as const }
      }
    }
    if (task.lastStatus === "running") throw new ScheduleError("Scheduled task is already running", 409)

    const runId = randomUUID()
    const prompt = trigger.kind === "webhook" ? trigger.template(task.prompt) : task.prompt
    const nextRunAt = task.enabled
      ? nextScheduledRun(task.schedule, now)
      : null
    db.query(`
      UPDATE scheduled_tasks SET last_status='running', last_run_at=?, next_run_at=?, last_session_id=NULL, run_id=?, run_pid=? WHERE id=?
    `).run(now, nextRunAt, runId, process.pid, id)
    if (trigger.kind === "webhook" && expiresAt !== null) {
      db.query(`
        INSERT INTO scheduled_webhook_deliveries (task_id, fingerprint, run_id, expires_at) VALUES (?,?,?,?)
        ON CONFLICT(task_id, fingerprint) DO UPDATE SET run_id=excluded.run_id, expires_at=excluded.expires_at
      `).run(id, trigger.fingerprint, runId, expiresAt)
    }
    return { runId, task, prompt }
  })
  if ("duplicate" in claim && claim.duplicate) return { runId: claim.runId, duplicate: true }
  if (claim.task && claim.prompt !== undefined) void execute(claim.task, claim.runId, claim.prompt)
  armTimer()
  return { runId: claim.runId }
}

async function execute(task: StoredTask, runId: string, prompt: string): Promise<void> {
  let succeeded = false
  try {
    const { target } = task
    let sessionId: string
    let done: Promise<boolean>
    if (target.mode === "bound") {
      sessionId = target.sessionId
      if (Store.incognitoOf(sessionId).incognito || !(await prepareSession(sessionId))) throw new Error("Target thread is unavailable")
      done = deliverToSession(sessionId, { prompt, shown: prompt, from: `Schedule: ${task.title}` }).succeeded
    } else {
      const started = await delegateTask(null, { ...target, title: task.title, task: prompt, link: false })
      sessionId = started.sessionId
      done = started.succeeded
    }
    try {
      retrySqliteBusy(() => db.query("UPDATE scheduled_tasks SET last_session_id=? WHERE id=? AND run_id=?").run(sessionId, task.id, runId))
    } catch (err) {
      console.warn("[lifecycle] could not record scheduled task session", err)
    }
    succeeded = await done
  } catch (err) {
    console.warn(`[lifecycle] scheduled task ${task.id} failed`, err instanceof Error ? err.message : String(err))
  } finally {
    try {
      retrySqliteTransaction(db, () => {
        const current = getScheduledTask(task.id, null)
        const now = Date.now()
        // A slow interval coalesces elapsed occurrences rather than catching up.
        const nextRunAt = current.enabled && current.schedule.type === "interval" &&
          current.nextRunAt !== null && current.nextRunAt <= now
          ? nextScheduledRun(current.schedule, now)
          : current.nextRunAt
        db.query("UPDATE scheduled_tasks SET last_status=?, next_run_at=?, run_pid=NULL WHERE id=? AND run_id=?")
          .run(succeeded ? "succeeded" : "failed", nextRunAt, task.id, runId)
      })
    } catch (err) {
      if (!(err instanceof ScheduleError && err.status === 404)) console.warn("[lifecycle] could not record scheduled task outcome", err)
    }
    armTimer()
  }
}

const dueFilter = "enabled=1 AND last_status!='running' AND next_run_at IS NOT NULL"
const nextOccurrence = db.query<{ next_run_at: number }, []>(`
  SELECT next_run_at FROM scheduled_tasks WHERE ${dueFilter} ORDER BY next_run_at LIMIT 1
`)
const dueOccurrences = db.query<{ id: string }, [number]>(`
  SELECT id FROM scheduled_tasks WHERE ${dueFilter} AND next_run_at<=? ORDER BY next_run_at
`)
let timer: ReturnType<typeof setTimeout> | undefined
let started = false

function armTimer(): void {
  clearTimeout(timer)
  if (!started) return
  const wait = isRetiring() ? 60_000 : Math.min(60_000, Math.max(0, (nextOccurrence.get()?.next_run_at ?? Infinity) - Date.now()))
  timer = setTimeout(tick, wait)
  timer.unref()
}

function recoverInterruptedRuns(): void {
  const running = db.query<{ id: string; run_pid: number; run_id: string }, []>(
    "SELECT id, run_pid, run_id FROM scheduled_tasks WHERE last_status='running'",
  ).all()
  for (const run of running) {
    // A draining predecessor may still own the run. Leave it until it exits.
    try {
      process.kill(run.run_pid, 0)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        db.query("UPDATE scheduled_tasks SET last_status='failed', run_pid=NULL WHERE id=? AND run_id=?").run(run.id, run.run_id)
      }
    }
  }
}

function tick(): void {
  try {
    if (!isRetiring()) {
      recoverInterruptedRuns()
      const now = Date.now()
      db.query("DELETE FROM scheduled_webhook_deliveries WHERE expires_at<=?").run(now)
      for (const row of dueOccurrences.all(now)) {
        try { runScheduledTask(row.id, null, { kind: "timer" }) }
        catch (err) {
          if (!(err instanceof ScheduleError)) throw err
        }
      }
    }
    armTimer()
  } catch (err) {
    console.warn("[lifecycle] schedule sweep failed", err)
    timer = setTimeout(tick, 60_000)
    timer.unref()
  }
}

export function startScheduleScheduler(origin: string, retiring: () => boolean): void {
  baseUrl = origin
  isRetiring = retiring
  started = true
  tick()
}

export function stopScheduleScheduler(): void {
  started = false
  clearTimeout(timer)
}
