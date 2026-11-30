export interface CdpTarget { id: string; type: string; url?: string; title?: string; webSocketDebuggerUrl?: string; lastActivity?: number }
export interface CdpNode { nodeId?: number; backendDOMNodeId?: number; ignored?: boolean; role?: { value?: string }; name?: { value?: string }; value?: { value?: string }; properties?: Array<{ name?: string; value?: { value?: unknown } }>; childIds?: number[] }

export class CdpClient {
  private ws?: WebSocket
  private nextId = 0
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private listeners = new Map<string, Set<(params: any) => void>>()
  private generation = 0
  private refs = new Map<string, number>()
  private connecting?: Promise<void>
  private closed = false

  constructor(private readonly baseUrl: string, private readonly targetId?: string) {}

  get refGeneration() { return this.generation }
  setRefs(refs: Map<string, number>) { this.refs = refs; this.generation++ }
  ref(id: string) { return this.refs.get(id) }

  on<T = any>(method: string, fn: (params: T) => void): () => void {
    let handlers = this.listeners.get(method)
    if (!handlers) this.listeners.set(method, handlers = new Set())
    handlers.add(fn)
    return () => { handlers.delete(fn) }
  }

  async targets(): Promise<CdpTarget[]> {
    const response = await fetch(`${this.baseUrl}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error(`CDP target discovery failed (${response.status})`)
    return await response.json() as CdpTarget[]
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("CDP client closed"))
    if (this.connecting) return this.connecting
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve()
    this.connecting = this.openSocket().finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async openSocket() {
    const targets = (await this.targets()).filter((target) => target.type === "page" && target.webSocketDebuggerUrl)
    const target = this.targetId
      ? targets.find((target) => target.id === this.targetId)
      : targets.length === 1 ? targets[0] : undefined
    if (!target?.webSocketDebuggerUrl) throw new Error("No unambiguous browser pane target. Open the Chunky desktop browser pane and try again.")
    if (this.closed) throw new Error("CDP client closed")
    // Discovery is loopback-only. Connect to the announced port even if
    // Chromium advertises its debugging socket with a different host spelling.
    const base = new URL(this.baseUrl)
    const socket = new URL(target.webSocketDebuggerUrl)
    socket.protocol = "ws:"
    socket.host = base.host
    const ws = new WebSocket(socket)
    this.ws = ws
    ws.onmessage = (event) => {
      try {
        const message = JSON.parse(String(event.data))
        if (message.id) {
          const pending = this.pending.get(message.id)
          if (!pending) return
          clearTimeout(pending.timer)
          this.pending.delete(message.id)
          if (message.error) pending.reject(new Error(message.error.message ?? "CDP error"))
          else pending.resolve(message.result)
        } else {
          for (const handler of this.listeners.get(message.method) ?? []) handler(message.params)
        }
      } catch { /* Ignore malformed messages and late events. */ }
    }
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connection timed out")), 5000)
      ws.onopen = () => { clearTimeout(timer); resolve() }
      ws.onerror = () => { clearTimeout(timer); reject(new Error("CDP connection failed")) }
      ws.onclose = () => {
        clearTimeout(timer)
        reject(new Error("CDP connection closed"))
        if (this.ws === ws) this.ws = undefined
        this.setRefs(new Map())
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer)
          pending.reject(new Error("CDP connection closed"))
        }
        this.pending.clear()
        for (const handler of this.listeners.get("connection.closed") ?? []) handler({})
      }
    })
    try {
      await opened
      // Page.enable must be first to observe an already-open JavaScript dialog.
      await this.send("Page.enable")
    } catch (error) {
      ws.close()
      throw error
    }
  }

  private send<T>(method: string, params?: unknown, timeout = 15000): Promise<T> {
    const ws = this.ws
    if (ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("CDP connection closed"))
    const id = ++this.nextId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async command<T = any>(method: string, params?: unknown, timeout?: number): Promise<T> {
    await this.connect()
    return this.send(method, params, timeout)
  }

  close() {
    this.closed = true
    this.ws?.close()
  }
}
export function validateHttpUrl(url: string): string | null { try { const u = new URL(url); return u.protocol === "http:" || u.protocol === "https:" ? null : "URL must use http or https" } catch { return "URL must be a valid http(s) URL" } }
export function interestingOutline(nodes: CdpNode[]): { text: string; refs: Map<string, number> } {
  const refs = new Map<string, number>(); let n = 0; const lines: string[] = []
  for (const node of nodes) { const role = String(node.role?.value ?? ""); const name = String(node.name?.value ?? ""); const value = node.value?.value ? ` value=${JSON.stringify(node.value.value)}` : ""; if (node.ignored || (!role && !name) || role === "generic") continue; const ref = node.backendDOMNodeId ? ` [e${++n}]` : ""; if (ref) refs.set(ref.slice(2, -1), node.backendDOMNodeId!); lines.push(`${"  ".repeat(Math.min(8, n ? 1 : 0))}${role || "node"} ${JSON.stringify(name)}${value}${ref}`) }
  return { text: lines.join("\n"), refs }
}
