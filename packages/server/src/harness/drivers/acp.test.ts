import { describe, expect, test } from "bun:test"
import type { AgentEvent } from "@chunky/protocol"
import type { HarnessTurnRequest } from "../types.ts"
import { createAcpDriver } from "./acp.ts"
import { parseCursorModels } from "./cursor.ts"

const fakeAgent = String.raw`
  import assert from "node:assert/strict"
  import { createInterface } from "node:readline"

  const mode = process.env.FAKE_ACP_MODE
  const agy = mode === "antigravity"
  const id = "native-session"
  const eager = process.env.FAKE_ACP_EAGER === "1"
  let authorized = agy && !eager
  let fresh = false
  let count = 0
  let model = "agent-default"
  let effort = "low"
  let heldPrompt
  const write = (msg) => console.log(JSON.stringify({jsonrpc:"2.0", ...msg}))
  const update = (sessionUpdate, rest = {}, sessionId = id) =>
    write({method:"session/update", params:{sessionId, update:{sessionUpdate, ...rest}}})
  const text = (text) => ({type:"text", text})
  const config = () => ({configOptions:[
    {id:"model", currentValue:model},
    {id:"thinking", category:"thought_level", currentValue:effort},
  ]})

  for await (const line of createInterface({input:process.stdin})) {
    const msg = JSON.parse(line)
    const p = msg.params
    const ok = (result = {}) => write({id:msg.id, result})
    switch (msg.method) {
      case "initialize":
        assert.equal(p.protocolVersion, 1)
        assert.equal(p.clientInfo.name, "chunky")
        assert.ok(p.clientInfo.version)
        assert.deepEqual(p.clientCapabilities, {fs:{readTextFile:false,writeTextFile:false},terminal:false})
        ok({
          protocolVersion:1,
          authMethods: agy ? [{id:"oauth-personal"}] : [{id:"other"}, {id:"cursor_login"}],
          agentCapabilities: agy
            ? {sessionCapabilities:{resume:{}}, _meta:{antigravity:{systemPrompt:{append:true}}}}
            : {loadSession:true, mcpCapabilities:{http:true}},
        })
        break
      case "authenticate":
        assert.equal(p.methodId, agy ? "oauth-personal" : "cursor_login")
        authorized = true
        ok()
        break
      case "session/new":
      case "session/load":
      case "session/resume":
        if (!authorized) {
          assert.equal(eager, false, "The client must authenticate before session setup")
          write({id:msg.id, error:{code:-32000, message:"Authentication required"}})
          break
        }
        assert.equal(p.cwd, process.cwd())
        assert.deepEqual(p.mcpServers, agy ? [] : [{
          type:"http", name:"chunky", url:"http://localhost/mcp",
          headers:[{name:"Authorization",value:"Bearer secret"}],
        }])
        if (agy) assert.deepEqual(p._meta, {antigravity:{systemPrompt:{append:"Instructions"}}})
        else assert.equal(p._meta, undefined)
        if (msg.method === "session/new") {
          fresh = true
          ok(agy ? {sessionId:id, models:{currentModelId:model}} : {sessionId:id, ...config()})
          break
        }
        assert.equal(msg.method, agy ? "session/resume" : "session/load")
        if (p.sessionId !== id) {
          write({id:msg.id, error:{code:-32602, message:"Missing session"}})
          break
        }
        update("agent_message_chunk", {content:text("replay")})
        ok(agy ? {models:{currentModelId:model}} : config())
        break
      case "session/set_config_option":
        assert.equal(agy, false)
        if (p.configId === "model") {
          assert.notEqual(model, p.value)
          model = p.value
        } else {
          assert.equal(p.configId, "thinking")
          assert.notEqual(effort, p.value)
          effort = p.value
        }
        ok(config())
        break
      case "session/set_model":
        assert.equal(agy, true)
        assert.notEqual(model, p.modelId)
        model = p.modelId
        ok()
        break
      case "session/prompt": {
        assert.equal(p.sessionId, id)
        assert.equal(model, "selected-model")
        if (!agy) assert.equal(effort, "high")
        count++
        const prompt = p.prompt[0].text
        const expected = fresh && count === 1 && !agy
          ? "<chunky_instructions>\nInstructions\n</chunky_instructions>\n\n"
          : ""
        assert.equal(prompt.startsWith("<chunky_instructions>"), Boolean(expected))
        if (expected) assert.ok(prompt.startsWith(expected))
        assert.deepEqual(p.prompt[1], {type:"image", mimeType:"image/png", data:"dGVzdA=="})
        if (prompt.endsWith("interrupt")) {
          heldPrompt = msg.id
          update("agent_message_chunk", {content:text("partial")})
          break
        }
        update("agent_message_chunk", {content:text("unrelated")}, "other-session")
        update("agent_thought_chunk", {content:text("thinking")})
        update("tool_call", {toolCallId:"echo", title:"Echo", rawInput:{text:"hi"}})
        update("tool_call_update", {toolCallId:"echo", status:"in_progress", content:[{type:"content", content:text("working")}]})
        write({id:"approval", method:"session/request_permission", params:{sessionId:id, options:[
          {kind:"allow_once", optionId:"once"}, {kind:"allow_always", optionId:"always"},
        ]}})
        write({id:"fs", method:"fs/read_text_file", params:{}})
        heldPrompt = msg.id
        break
      }
      case "session/cancel":
        assert.equal(p.sessionId, id)
        update("agent_message_chunk", {content:text("late")})
        write({id:heldPrompt, result:{stopReason:"cancelled"}})
        break
      case undefined:
        if (msg.id === "approval") assert.deepEqual(msg.result, {outcome:{outcome:"selected", optionId:"always"}})
        if (msg.id === "fs") {
          assert.equal(msg.error.code, -32601)
          update("tool_call_update", {toolCallId:"echo", status:"completed", rawOutput:{echoed:"hi"}})
          update("tool_call_update", {toolCallId:"echo", status:"completed"})
          update("tool_call_update", {toolCallId:"fail", kind:"execute", status:"failed", content:[{type:"content",content:text("failed")}]})
          update("agent_message_chunk", {content:text("PONG")})
          update("usage_update", {used:100, size:1000})
          update("usage_update", {usage:{inputTokens:10, outputTokens:2, cachedReadTokens:3}})
          write({id:heldPrompt, result:{stopReason:"max_tokens", usage:{inputTokens:10, outputTokens:2}}})
        }
        break
      default:
        assert.fail("unexpected method " + msg.method)
    }
  }
`

function driver(mode: "cursor" | "antigravity", authenticateEagerly = false) {
  return createAcpDriver({
    id: mode,
    providerId: mode,
    label: "Fake ACP",
    installHint: "",
    binaryNames: ["bun"],
    async findBinary() { return process.execPath },
    args: ["-e", fakeAgent],
    env: { ...process.env, FAKE_ACP_MODE: mode, FAKE_ACP_EAGER: authenticateEagerly ? "1" : "0" },
    authenticateEagerly,
    ...(mode === "antigravity"
      ? { resumeMethod: "resume", systemPromptExtension: "antigravity", authMethodId: "oauth-personal" }
      : { authMethodId: "cursor_login" }),
  })
}

function request(emit: HarnessTurnRequest["emit"]): HarnessTurnRequest {
  return {
    sessionId: "chunky",
    resumeId: null,
    workspace: process.cwd(),
    prompt: "prompt",
    images: [{ mediaType: "image/png", base64: "dGVzdA==" }],
    selection: { provider: "cursor", model: "selected-model", effort: "high" },
    systemAppend: "Instructions",
    mcp: { url: "http://localhost/mcp", token: "secret", headers: { Authorization: "Bearer secret" } },
    signal: AbortSignal.timeout(4_000),
    emit,
  }
}

describe("ACP", () => {
  test("translates updates, reuses the live process, loads without replay, and replaces a missing session", async () => {
    const acp = driver("cursor")
    const events: AgentEvent[] = []
    const req = request((event) => events.push(event))
    try {
      const first = await acp.runTurn(req)
      expect(first).toEqual({ nativeSessionId: "native-session", finalText: "PONG" })
      expect(events).toEqual([
        { type: "reasoning.start" },
        { type: "reasoning.delta", text: "thinking" },
        { type: "reasoning.end" },
        { type: "tool.start", id: "echo", name: "Echo", input: { text: "hi" } },
        { type: "tool.progress", id: "echo", chunk: "working" },
        { type: "tool.end", id: "echo", ok: true, output: '{\n  "echoed": "hi"\n}' },
        { type: "tool.start", id: "fail", name: "execute", input: {} },
        { type: "tool.end", id: "fail", ok: false, output: "failed" },
        { type: "message.start", role: "assistant" },
        { type: "message.delta", text: "PONG" },
        { type: "usage.update", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } },
        { type: "message.end", reason: "max_tokens" },
      ])

      events.length = 0
      expect(await acp.runTurn({ ...req, resumeId: first.nativeSessionId! })).toEqual(first)
      acp.dispose?.(req.sessionId)
      expect(await acp.runTurn({ ...req, resumeId: first.nativeSessionId! })).toEqual(first)
      acp.dispose?.(req.sessionId)
      expect(await acp.runTurn({ ...req, resumeId: "missing" })).toEqual(first)
      expect(events.filter((event) => event.type === "message.delta").map((event) => event.text)).toEqual(["PONG", "PONG", "PONG"])
    } finally {
      acp.shutdown?.()
    }
  })

  test("uses Antigravity OAuth, resume, and system prompt metadata without unadvertised HTTP MCP", async () => {
    const acp = driver("antigravity", true)
    const req = request(() => {})
    try {
      const first = await acp.runTurn(req)
      acp.dispose?.(req.sessionId)
      expect(await acp.runTurn({ ...req, resumeId: first.nativeSessionId! })).toEqual(first)
    } finally {
      acp.shutdown?.()
    }
  })

  test("cancels the prompt and reuses the process after the agent acknowledges", async () => {
    const acp = driver("cursor", true)
    const controller = new AbortController()
    const events: AgentEvent[] = []
    const req = request((event) => {
      events.push(event)
      if (event.type === "message.delta") controller.abort()
    })
    try {
      const result = await acp.runTurn({ ...req, prompt: "interrupt", signal: controller.signal })
      expect(result).toEqual({ nativeSessionId: "native-session", finalText: "partial" })
      expect(events).toEqual([
        { type: "message.start", role: "assistant" },
        { type: "message.delta", text: "partial" },
        { type: "message.end", reason: "interrupted" },
      ])
      expect(await acp.runTurn({ ...req, resumeId: result.nativeSessionId!, emit: () => {} })).toEqual({
        nativeSessionId: result.nativeSessionId, finalText: "PONG",
      })
    } finally {
      acp.shutdown?.()
    }
  })

  test("parses Cursor model IDs and ignores the CLI authentication error", () => {
    expect(parseCursorModels("Available models:\n\x1b[32mauto\x1b[0m - Auto\nclaude-sonnet-4.6 — Claude Sonnet 4.6"))
      .toEqual([{ id: "auto", name: "Auto", reasoning: false }, { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6", reasoning: false }])
    expect(parseCursorModels("Error: Authentication required. Run 'agent login'.")).toEqual([])
  })
})
