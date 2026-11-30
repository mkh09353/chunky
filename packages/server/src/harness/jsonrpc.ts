// Newline-delimited JSON-RPC 2.0 over a child process's stdio — the transport
// shared by `codex app-server` and ACP agents (Cursor, Antigravity/Gemini).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"

export type JsonRpcId = number | string
export interface JsonRpcMessage {
  jsonrpc?: "2.0"
  id?: JsonRpcId | null
  method?: string
  params?: any
  result?: any
  error?: { code: number; message: string; data?: unknown }
}

export class JsonRpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message)
    this.name = "JsonRpcError"
  }
}

export interface JsonRpcProcessOptions {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Label used in error messages and logs. */
  label: string
  /** Omit the `jsonrpc: "2.0"` field on outgoing messages (codex app-server style). */
  omitJsonrpcField?: boolean
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; method: string }

/** A long-lived JSON-RPC peer. Server→client requests go to `onRequest`
 *  (its return value is the response), notifications to `onNotification`. */
export class JsonRpcProcess {
  readonly child: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<JsonRpcId, Pending>()
  private closed = false
  private stderrTail: string[] = []
  onNotification: (method: string, params: any) => void = () => {}
  onRequest: (method: string, params: any) => Promise<unknown> | unknown = (method) => {
    throw new JsonRpcError(`method not supported by Chunky: ${method}`, -32601)
  }
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {}

  constructor(private readonly options: JsonRpcProcessOptions) {
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    const rl = createInterface({ input: this.child.stdout })
    rl.on("line", (line) => this.handleLine(line))
    this.child.stderr.on("data", (chunk: Buffer) => {
      for (const l of chunk.toString("utf8").split("\n")) {
        if (!l.trim()) continue
        this.stderrTail.push(l)
        if (this.stderrTail.length > 40) this.stderrTail.shift()
      }
    })
    this.child.on("error", (err) => this.fail(err))
    this.child.on("exit", (code, signal) => {
      this.fail(new Error(`${options.label} exited (${signal ?? code})${this.stderrSummary()}`))
      this.onExit(code, signal)
    })
  }

  get alive(): boolean { return !this.closed }

  stderrSummary(): string {
    const tail = this.stderrTail.slice(-6).join("\n").trim()
    return tail ? `\n${tail}` : ""
  }

  private fail(err: Error): void {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
  }

  private write(msg: JsonRpcMessage): void {
    if (this.closed) throw new Error(`${this.options.label} is not running`)
    const out = this.options.omitJsonrpcField ? msg : { jsonrpc: "2.0" as const, ...msg }
    this.child.stdin.write(`${JSON.stringify(out)}\n`)
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed || trimmed[0] !== "{") return
    let msg: JsonRpcMessage
    try { msg = JSON.parse(trimmed) } catch { return }
    if (msg.method && msg.id != null) {
      // Server → client request.
      const id = msg.id
      Promise.resolve()
        .then(() => this.onRequest(msg.method!, msg.params))
        .then(
          (result) => { try { this.write({ id, result: result ?? null }) } catch {} },
          (err) => {
            const e = err instanceof JsonRpcError ? err : new JsonRpcError((err as Error)?.message ?? String(err), -32603)
            try { this.write({ id, error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } }) } catch {}
          },
        )
      return
    }
    if (msg.method) {
      try { this.onNotification(msg.method, msg.params) } catch {}
      return
    }
    if (msg.id != null) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.reject(new JsonRpcError(`${this.options.label} ${p.method}: ${msg.error.message}`, msg.error.code, msg.error.data))
      else p.resolve(msg.result)
    }
  }

  request<T = any>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs) timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.options.label} ${method} timed out after ${timeoutMs}ms${this.stderrSummary()}`))
      }, timeoutMs)
      this.pending.set(id, {
        method,
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v) },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e) },
      })
      try { this.write({ id, method, ...(params !== undefined ? { params } : {}) }) } catch (err) {
        this.pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(err as Error)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params !== undefined ? { params } : {}) })
  }

  kill(): void {
    if (this.closed && this.child.exitCode != null) return
    this.fail(new Error(`${this.options.label} stopped`))
    try { this.child.kill("SIGTERM") } catch {}
    const t = setTimeout(() => { try { this.child.kill("SIGKILL") } catch {} }, 3000)
    t.unref?.()
  }
}

/** Resolve a binary on PATH plus common install dirs. */
export async function findBinary(names: string[], extraDirs: string[] = []): Promise<string | null> {
  const home = process.env.HOME ?? ""
  const dirs = [
    ...extraDirs,
    ...(process.env.PATH ?? "").split(":"),
    `${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`, `${home}/.cargo/bin`,
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin",
  ].filter(Boolean)
  const { existsSync, statSync } = await import("node:fs")
  for (const name of names) {
    if (name.startsWith("/")) { if (existsSync(name)) return name; continue }
    for (const dir of dirs) {
      const p = `${dir}/${name}`
      try { if (existsSync(p) && statSync(p).isFile()) return p } catch {}
    }
  }
  return null
}

/** Every existing candidate for `names`, in search order (deduplicated by real path). */
export async function findBinaries(names: string[], extraDirs: string[] = []): Promise<string[]> {
  const home = process.env.HOME ?? ""
  const dirs = [
    ...extraDirs,
    ...(process.env.PATH ?? "").split(":"),
    `${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.npm-global/bin`, `${home}/.cargo/bin`,
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin",
  ].filter(Boolean)
  const { existsSync, statSync, realpathSync } = await import("node:fs")
  const out: string[] = []
  const seen = new Set<string>()
  for (const name of names) {
    for (const dir of name.startsWith("/") ? [""] : dirs) {
      const p = name.startsWith("/") ? name : `${dir}/${name}`
      try {
        if (!existsSync(p) || !statSync(p).isFile()) continue
        const real = realpathSync(p)
        if (seen.has(real)) continue
        seen.add(real)
        out.push(p)
      } catch {}
    }
  }
  return out
}

function semver(text: string | null | undefined): number[] | null {
  const m = text?.match(/(\d+)\.(\d+)\.(\d+)/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** When several installs exist (e.g. a stale global npm copy shadowing a newer
 *  Homebrew one), pick the highest `--version`; ties keep PATH order. */
export async function findNewestBinary(names: string[], versionArgs = ["--version"]): Promise<{ path: string; version?: string } | null> {
  const candidates = await findBinaries(names)
  if (candidates.length <= 1) return candidates[0] ? { path: candidates[0] } : null
  const probe = async (path: string) => {
    const version = (await captureOutput(path, versionArgs, 8000))?.split("\n")[0]?.trim()
    return { path, ...(version ? { version } : {}), v: semver(version) }
  }
  // PATH order wins unless the preferred install is PROVABLY older.
  let best = await probe(candidates[0]!)
  if (!best.v) return { path: best.path }
  for (const path of candidates.slice(1)) {
    const c = await probe(path)
    if (!c.v) continue
    const newer = c.v[0]! > best.v![0]! || (c.v[0] === best.v![0] && (c.v[1]! > best.v![1]! || (c.v[1] === best.v![1] && c.v[2]! > best.v![2]!)))
    if (newer) best = c
  }
  return { path: best.path, ...(best.version ? { version: best.version } : {}) }
}

/** Run `bin args` and return trimmed stdout (null on failure/timeout). */
export async function captureOutput(bin: string, args: string[], timeoutMs = 8000, env?: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    let out = ""
    let done = false
    const child = spawn(bin, args, { env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] })
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v) } }
    const t = setTimeout(() => { try { child.kill("SIGKILL") } catch {}; finish(null) }, timeoutMs)
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8") })
    child.stderr.on("data", (c: Buffer) => { out += c.toString("utf8") })
    child.on("error", () => { clearTimeout(t); finish(null) })
    child.on("exit", (code) => { clearTimeout(t); finish(code === 0 ? out.trim() : (out.trim() || null)) })
  })
}
