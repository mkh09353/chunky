// A deterministic harness for integration tests and demos (CHUNKY_FAKE_HARNESS=1).
// It "answers" by echoing, and treats lines of the form
//   MCP <tool_name> <json-args>
// as tool calls it makes against Chunky's orchestration MCP endpoint — exactly
// what a real harness does — so the whole delegate/report-back loop can be
// exercised end-to-end without a model.
import type { HarnessDriver } from "../types.ts"
import { TurnEmitter } from "../turn-emitter.ts"

const turns = new Map<string, number>()

async function mcpCall(url: string, headers: Record<string, string>, name: string | null, args: unknown): Promise<{ ok: boolean; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...(name ? { method: "tools/call", params: { name, arguments: args } } : { method: "tools/list" }) }),
  })
  const body = (await res.json()) as any
  if (body.error) return { ok: false, text: body.error.message }
  if (!name) return { ok: true, text: JSON.stringify(body.result.tools.map((tool: { name: string }) => tool.name)) }
  const text = (body.result?.content ?? []).map((c: any) => c.text ?? "").join("\n")
  return { ok: !body.result?.isError, text }
}

export const fakeDriver: HarnessDriver = {
  id: "fake" as any,
  providerId: "fake-harness",
  label: "Fake harness (tests)",
  installHint: "Set CHUNKY_FAKE_HARNESS=1.",
  capabilities: { resume: true, images: false, orchestrationTools: true, interrupt: true, effort: false },
  async detect() { return { installed: true, version: "test", auth: "ok" } },
  async listModels() { return [{ id: "echo", name: "Echo", reasoning: false }] },
  async runTurn(req) {
    const out = new TurnEmitter(req.emit)
    const nativeId = req.resumeId ?? `fake-${req.sessionId}`
    const n = (turns.get(nativeId) ?? 0) + 1
    turns.set(nativeId, n)
    const plain = req.prompt.split("\n").filter((l) => !l.trim().startsWith("MCP ")).join("\n")
    const delay = Number(/FAKE_DELAY_MS=(\d+)/.exec(plain)?.[1] ?? 0)
    const after = Number(/FAKE_AFTER_MS=(\d+)/.exec(plain)?.[1] ?? 0)
    if (delay) await new Promise((r) => setTimeout(r, delay))
    if (req.signal.aborted) return { nativeSessionId: nativeId, finalText: out.finish("interrupted") }
    const results: string[] = []
    for (const line of req.prompt.split("\n")) {
      if (line.trim() === "MCP_LIST" && req.mcp) {
        results.push((await mcpCall(req.mcp.url, req.mcp.headers, null, {})).text)
        continue
      }
      const m = /^MCP (\S+) (.*)$/.exec(line.trim())
      if (!m || !req.mcp) continue
      const id = `fake-tool-${n}-${results.length}`
      let args: unknown = {}
      try { args = JSON.parse(m[2]!) } catch {}
      out.toolStart(id, `mcp:chunky.${m[1]}`, args)
      const r = await mcpCall(req.mcp.url, req.mcp.headers, m[1]!, args)
      out.toolEnd(id, r.ok, r.text)
      results.push(r.text)
    }
    if (after) await new Promise((r) => setTimeout(r, after))
    const last = req.prompt.trim().split("\n").filter((l) => !l.startsWith("MCP ")).at(-1) ?? ""
    out.text(`echo(turn ${n}): ${last.slice(0, 400)}`)
    if (results.length) out.text(`\n\ntool results:\n${results.join("\n---\n")}`)
    // Report-back prompts are hidden in the transcript. Echo their structured
    // fields so integration tests can verify what the parent actually received.
    if (/^<chunky_task_result /m.test(req.prompt)) {
      const fields = req.prompt.match(/^(?:<output>.*<\/output>|<output_missing \/>)$/gm)
      if (fields?.length) out.text(`\n\n${fields.join("\n")}`)
    }
    if (req.systemAppend.includes("<persona")) out.text(`\n\n[persona active]`)
    out.usage({ inputTokens: req.prompt.length, outputTokens: 10 })
    return { nativeSessionId: nativeId, finalText: out.finish("complete") }
  },
}
