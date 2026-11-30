// Durable orchestration state: native harness session ids, cross-session tasks,
// personas and their update feed, and the thread-search index. It shares the
// durable database file with Store (separate connection, WAL) so it needs no
// changes to Store's private schema.
import type {
  OrchestrationTask,
  OrchestrationTaskStatus,
  Persona,
  PersonaOwnership,
  PersonaUpdate,
  PersonaUpdateKind,
} from "@chunky/protocol"
import { openSqlite } from "../sqlite.ts"
import { durableDbPath } from "../store.ts"

const db = openSqlite(durableDbPath)
db.exec(`
  CREATE TABLE IF NOT EXISTS harness_sessions (
    session_id   TEXT NOT NULL,
    harness      TEXT NOT NULL,
    native_id    TEXT NOT NULL,
    model        TEXT,
    updated_at   INTEGER NOT NULL,
    PRIMARY KEY (session_id, harness)
  );
  CREATE TABLE IF NOT EXISTS orchestration_tasks (
    task_id            TEXT PRIMARY KEY,
    parent_session_id  TEXT NOT NULL,
    child_session_id   TEXT NOT NULL,
    title              TEXT NOT NULL,
    role               TEXT,
    provider           TEXT NOT NULL,
    model              TEXT,
    persona_id         TEXT,
    status             TEXT NOT NULL,
    result             TEXT,
    error              TEXT,
    created_at         INTEGER NOT NULL,
    completed_at       INTEGER,
    delivered          INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS orchestration_tasks_parent ON orchestration_tasks(parent_session_id, created_at);
  CREATE INDEX IF NOT EXISTS orchestration_tasks_child ON orchestration_tasks(child_session_id);
  CREATE TABLE IF NOT EXISTS orchestration_run_outputs (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    task_id     TEXT,
    schema_json TEXT NOT NULL,
    output_json TEXT,
    status      TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE INDEX IF NOT EXISTS orchestration_run_outputs_session ON orchestration_run_outputs(session_id);
  CREATE INDEX IF NOT EXISTS orchestration_run_outputs_task ON orchestration_run_outputs(task_id);
  CREATE TABLE IF NOT EXISTS personas (
    id                 TEXT PRIMARY KEY,
    handle             TEXT NOT NULL UNIQUE,
    name               TEXT NOT NULL,
    emoji              TEXT,
    driver             TEXT NOT NULL,
    instructions       TEXT NOT NULL DEFAULT '',
    memory             TEXT NOT NULL DEFAULT '',
    owns               TEXT NOT NULL DEFAULT '[]',
    home_session_id    TEXT,
    heartbeat_minutes  INTEGER,
    enabled            INTEGER NOT NULL DEFAULT 1,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    last_heartbeat_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS persona_updates (
    id          TEXT PRIMARY KEY,
    persona_id  TEXT NOT NULL,
    session_id  TEXT,
    kind        TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS persona_updates_persona ON persona_updates(persona_id, created_at);
  CREATE TABLE IF NOT EXISTS session_personas (
    session_id  TEXT PRIMARY KEY,
    persona_id  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS thread_search_state (
    session_id   TEXT PRIMARY KEY,
    indexed_seq  INTEGER NOT NULL,
    indexed_at   INTEGER NOT NULL
  );
`)
// FTS5 creation races when two processes open a fresh database at once (the
// loser sees the winner's shadow tables). Check first, and tolerate the race.
function ensureSearchTable(): void {
  for (let attempt = 0; attempt < 5; attempt++) {
    const exists = db.query("SELECT 1 FROM sqlite_master WHERE name='thread_search'").get()
    if (exists) return
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS thread_search USING fts5(session_id UNINDEXED, title, body, tokenize = 'porter unicode61')`)
      return
    } catch (err) {
      if (attempt === 4) throw err
      Bun.sleepSync(20 * (attempt + 1))
    }
  }
}
ensureSearchTable()

export function orchestrationDb() { return db }

// ---- native harness sessions ----

export const HarnessSessions = {
  get(sessionId: string, harness: string): { nativeId: string; model: string | null } | null {
    const row = db.query("SELECT native_id, model FROM harness_sessions WHERE session_id=? AND harness=?").get(sessionId, harness) as
      | { native_id: string; model: string | null }
      | null
    return row ? { nativeId: row.native_id, model: row.model } : null
  },
  set(sessionId: string, harness: string, nativeId: string, model?: string | null): void {
    db.query(
      `INSERT INTO harness_sessions (session_id, harness, native_id, model, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(session_id, harness) DO UPDATE SET native_id=excluded.native_id, model=excluded.model, updated_at=excluded.updated_at`,
    ).run(sessionId, harness, nativeId, model ?? null, Date.now())
  },
  clear(sessionId: string, harness?: string): void {
    if (harness) db.query("DELETE FROM harness_sessions WHERE session_id=? AND harness=?").run(sessionId, harness)
    else db.query("DELETE FROM harness_sessions WHERE session_id=?").run(sessionId)
  },
}

// ---- structured run outputs ----

type RunOutputRow = {
  id: string; schema_json: string; output_json: string | null; status: "pending" | "submitted" | "missing"
}

function runOutputFromRow(row: RunOutputRow | null) {
  if (!row) return null
  return {
    id: row.id,
    schema: JSON.parse(row.schema_json) as Record<string, unknown>,
    status: row.status,
    ...(row.output_json !== null ? { output: JSON.parse(row.output_json) as unknown } : {}),
  }
}

export const RunOutputs = {
  create(id: string, sessionId: string, schema: Record<string, unknown>, taskId?: string): void {
    db.query("INSERT INTO orchestration_run_outputs (id, session_id, task_id, schema_json) VALUES (?, ?, ?, ?)")
      .run(id, sessionId, taskId ?? null, JSON.stringify(schema))
  },
  get(id: string) {
    return runOutputFromRow(db.query("SELECT * FROM orchestration_run_outputs WHERE id=?").get(id) as RunOutputRow | null)
  },
  latest(sessionId: string) {
    return runOutputFromRow(db.query("SELECT * FROM orchestration_run_outputs WHERE session_id=? ORDER BY rowid DESC LIMIT 1").get(sessionId) as RunOutputRow | null)
  },
  forTask(taskId: string) {
    return runOutputFromRow(db.query("SELECT * FROM orchestration_run_outputs WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(taskId) as RunOutputRow | null)
  },
  submit(id: string, json: string): boolean {
    return db.query("UPDATE orchestration_run_outputs SET output_json=?, status='submitted' WHERE id=? AND status='pending'")
      .run(json, id).changes > 0
  },
  markMissing(id: string): void {
    db.query("UPDATE orchestration_run_outputs SET status='missing' WHERE id=? AND status='pending'").run(id)
  },
  markOrphansMissing(): void {
    db.query("UPDATE orchestration_run_outputs SET status='missing' WHERE status='pending'").run()
  },
  detachTask(taskId: string): void {
    db.query("UPDATE orchestration_run_outputs SET task_id=NULL WHERE task_id=?").run(taskId)
  },
  remove(id: string): void {
    db.query("DELETE FROM orchestration_run_outputs WHERE id=?").run(id)
  },
}

// ---- tasks ----

type TaskRow = {
  task_id: string; parent_session_id: string; child_session_id: string; title: string; role: string | null
  provider: string; model: string | null; persona_id: string | null; status: string; result: string | null
  error: string | null; created_at: number; completed_at: number | null; delivered: number
}

function taskFromRow(r: TaskRow): OrchestrationTask {
  const output = RunOutputs.forTask(r.task_id)
  return {
    ...(output ? { outputSchema: output.schema } : {}),
    ...(output?.status === "submitted" ? { output: output.output } : {}),
    ...(output?.status === "missing" ? { outputMissing: true } : {}),
    taskId: r.task_id,
    parentSessionId: r.parent_session_id,
    childSessionId: r.child_session_id,
    title: r.title,
    ...(r.role ? { role: r.role } : {}),
    provider: r.provider,
    ...(r.model ? { model: r.model } : {}),
    ...(r.persona_id ? { personaId: r.persona_id } : {}),
    status: r.status as OrchestrationTaskStatus,
    ...(r.result != null ? { result: r.result } : {}),
    ...(r.error != null ? { error: r.error } : {}),
    createdAt: r.created_at,
    ...(r.completed_at != null ? { completedAt: r.completed_at } : {}),
    delivered: r.delivered === 1,
  }
}

export const Tasks = {
  create(t: Omit<OrchestrationTask, "status" | "delivered" | "createdAt"> & { createdAt?: number }): OrchestrationTask {
    db.query(
      `INSERT INTO orchestration_tasks (task_id, parent_session_id, child_session_id, title, role, provider, model, persona_id, status, created_at)
       VALUES (?,?,?,?,?,?,?,?, 'running', ?)`,
    ).run(t.taskId, t.parentSessionId, t.childSessionId, t.title, t.role ?? null, t.provider, t.model ?? null, t.personaId ?? null, t.createdAt ?? Date.now())
    return Tasks.get(t.taskId)!
  },
  get(taskId: string): OrchestrationTask | null {
    const row = db.query("SELECT * FROM orchestration_tasks WHERE task_id=?").get(taskId) as TaskRow | null
    return row ? taskFromRow(row) : null
  },
  /** Accepts a full id or an unambiguous prefix (agents often abbreviate). */
  resolve(ref: string): OrchestrationTask | null {
    const exact = Tasks.get(ref)
    if (exact) return exact
    const rows = db.query("SELECT * FROM orchestration_tasks WHERE task_id LIKE ? LIMIT 2").all(`${ref.replace(/[%_]/g, "")}%`) as TaskRow[]
    return rows.length === 1 ? taskFromRow(rows[0]!) : null
  },
  forParent(parentSessionId: string): OrchestrationTask[] {
    return (db.query("SELECT * FROM orchestration_tasks WHERE parent_session_id=? ORDER BY created_at").all(parentSessionId) as TaskRow[]).map(taskFromRow)
  },
  forChild(childSessionId: string): OrchestrationTask | null {
    const row = db.query("SELECT * FROM orchestration_tasks WHERE child_session_id=? ORDER BY created_at DESC LIMIT 1").get(childSessionId) as TaskRow | null
    return row ? taskFromRow(row) : null
  },
  recent(limit = 100): OrchestrationTask[] {
    return (db.query("SELECT * FROM orchestration_tasks ORDER BY created_at DESC LIMIT ?").all(limit) as TaskRow[]).map(taskFromRow)
  },
  running(): OrchestrationTask[] {
    return (db.query("SELECT * FROM orchestration_tasks WHERE status='running'").all() as TaskRow[]).map(taskFromRow)
  },
  finish(taskId: string, status: Exclude<OrchestrationTaskStatus, "running">, result: string | null, error?: string | null): OrchestrationTask | null {
    db.query("UPDATE orchestration_tasks SET status=?, result=?, error=?, completed_at=? WHERE task_id=? AND status='running'")
      .run(status, result, error ?? null, Date.now(), taskId)
    return Tasks.get(taskId)
  },
  /** A finished task that was re-engaged (thread_send to its child) runs again. */
  reopen(taskId: string): void {
    db.query("UPDATE orchestration_tasks SET status='running', completed_at=NULL, delivered=0 WHERE task_id=?").run(taskId)
  },
  markDelivered(taskId: string): void {
    db.query("UPDATE orchestration_tasks SET delivered=1 WHERE task_id=?").run(taskId)
  },
  parentLinks(): Map<string, OrchestrationTask> {
    const out = new Map<string, OrchestrationTask>()
    for (const row of db.query("SELECT * FROM orchestration_tasks ORDER BY created_at").all() as TaskRow[]) out.set(row.child_session_id, taskFromRow(row))
    return out
  },
}

// ---- personas ----

type PersonaRow = {
  id: string; handle: string; name: string; emoji: string | null; driver: string; instructions: string; memory: string
  owns: string; home_session_id: string | null; heartbeat_minutes: number | null; enabled: number
  created_at: number; updated_at: number; last_heartbeat_at: number | null
}

function personaFromRow(r: PersonaRow): Persona {
  let driver: Persona["driver"] = { provider: "chunky" }
  let owns: PersonaOwnership[] = []
  try { driver = JSON.parse(r.driver) } catch {}
  try { owns = JSON.parse(r.owns) } catch {}
  return {
    id: r.id,
    handle: r.handle,
    name: r.name,
    ...(r.emoji ? { emoji: r.emoji } : {}),
    driver,
    instructions: r.instructions,
    memory: r.memory,
    owns,
    ...(r.home_session_id ? { homeSessionId: r.home_session_id } : {}),
    heartbeatMinutes: r.heartbeat_minutes,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_heartbeat_at != null ? { lastHeartbeatAt: r.last_heartbeat_at } : {}),
  }
}

export const Personas = {
  list(): Persona[] {
    return (db.query("SELECT * FROM personas ORDER BY created_at").all() as PersonaRow[]).map(personaFromRow)
  },
  get(id: string): Persona | null {
    const row = db.query("SELECT * FROM personas WHERE id=?").get(id) as PersonaRow | null
    return row ? personaFromRow(row) : null
  },
  byHandle(handle: string): Persona | null {
    const row = db.query("SELECT * FROM personas WHERE handle=?").get(handle.replace(/^@/, "").toLowerCase()) as PersonaRow | null
    return row ? personaFromRow(row) : null
  },
  /** id, @handle, or handle. */
  resolve(ref: string): Persona | null {
    return Personas.get(ref) ?? Personas.byHandle(ref)
  },
  put(p: Persona): Persona {
    db.query(
      `INSERT INTO personas (id, handle, name, emoji, driver, instructions, memory, owns, home_session_id, heartbeat_minutes, enabled, created_at, updated_at, last_heartbeat_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET handle=excluded.handle, name=excluded.name, emoji=excluded.emoji, driver=excluded.driver,
         instructions=excluded.instructions, memory=excluded.memory, owns=excluded.owns, home_session_id=excluded.home_session_id,
         heartbeat_minutes=excluded.heartbeat_minutes, enabled=excluded.enabled, updated_at=excluded.updated_at,
         last_heartbeat_at=excluded.last_heartbeat_at`,
    ).run(
      p.id, p.handle, p.name, p.emoji ?? null, JSON.stringify(p.driver), p.instructions, p.memory, JSON.stringify(p.owns),
      p.homeSessionId ?? null, p.heartbeatMinutes ?? null, p.enabled ? 1 : 0, p.createdAt, p.updatedAt, p.lastHeartbeatAt ?? null,
    )
    return Personas.get(p.id)!
  },
  delete(id: string): boolean {
    db.query("DELETE FROM session_personas WHERE persona_id=?").run(id)
    return db.query("DELETE FROM personas WHERE id=?").run(id).changes > 0
  },
  forSession(sessionId: string): Persona | null {
    const row = db.query("SELECT persona_id FROM session_personas WHERE session_id=?").get(sessionId) as { persona_id: string } | null
    return row ? Personas.get(row.persona_id) : null
  },
  assign(sessionId: string, personaId: string | null): void {
    if (personaId) db.query("INSERT INTO session_personas (session_id, persona_id) VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET persona_id=excluded.persona_id").run(sessionId, personaId)
    else db.query("DELETE FROM session_personas WHERE session_id=?").run(sessionId)
  },
  sessionAssignments(): Map<string, string> {
    const out = new Map<string, string>()
    for (const r of db.query("SELECT session_id, persona_id FROM session_personas").all() as Array<{ session_id: string; persona_id: string }>) out.set(r.session_id, r.persona_id)
    return out
  },
  addUpdate(u: { id: string; personaId: string; sessionId?: string; kind: PersonaUpdateKind; text: string }): PersonaUpdate {
    const createdAt = Date.now()
    db.query("INSERT INTO persona_updates (id, persona_id, session_id, kind, text, created_at) VALUES (?,?,?,?,?,?)")
      .run(u.id, u.personaId, u.sessionId ?? null, u.kind, u.text, createdAt)
    return { ...u, createdAt }
  },
  updates(personaId?: string, limit = 50): PersonaUpdate[] {
    const rows = (personaId
      ? db.query("SELECT * FROM persona_updates WHERE persona_id=? ORDER BY created_at DESC LIMIT ?").all(personaId, limit)
      : db.query("SELECT * FROM persona_updates ORDER BY created_at DESC LIMIT ?").all(limit)) as Array<{
      id: string; persona_id: string; session_id: string | null; kind: string; text: string; created_at: number
    }>
    return rows.map((r) => ({
      id: r.id, personaId: r.persona_id, ...(r.session_id ? { sessionId: r.session_id } : {}),
      kind: r.kind as PersonaUpdateKind, text: r.text, createdAt: r.created_at,
    }))
  },
}
