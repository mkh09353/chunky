import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentEvent } from "@chunky/protocol"
import type { HarnessTurnRequest } from "../types.ts"
import { codexDriver } from "./codex.ts"

let fixture: string
const originalPath = process.env.PATH

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), "chunky-codex-test-"))
  process.env.PATH = `${fixture}:${originalPath ?? ""}`
  writeFileSync(join(fixture, "codex"), `#!${process.execPath}
const assert = require("node:assert/strict");
const readline = require("node:readline");
const { appendFileSync } = require("node:fs");
const record = (method) => appendFileSync(__dirname + "/thread-requests", method + "\\n");
let initialized = false;
let archived = true;
let resumed = false;
let turns = 0;
let modelPages = 0;
let pendingCompletion;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const notify = (method, params) => send({ method, params });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, jsonrpc, result } = JSON.parse(line);
  assert.equal(jsonrpc, undefined);
  const reply = (result) => send({ id, result });
  const fail = (message) => send({ id, error: { code: -32600, message } });
  if (id === "permission") {
    assert.deepEqual(result, { permissions: { network: { enabled: true } }, scope: "turn" });
    return notify("turn/completed", pendingCompletion);
  }
  if (method === "initialize") {
    assert.equal(process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, "Chunky");
    assert.equal(params.clientInfo.name, "chunky");
    assert.equal(params.capabilities.experimentalApi, true);
    return reply({});
  }
  if (method === "initialized") {
    initialized = true;
    return;
  }
  assert(initialized);
  switch (method) {
    case "thread/start":
      assert.deepEqual(params.config, {
        "mcp_servers.chunky.url": "http://127.0.0.1:1234/mcp",
        "mcp_servers.chunky.http_headers": { Authorization: "Bearer test" },
        "mcp_servers.chunky.tool_timeout_sec": 1830,
      });
      return reply({ thread: { id: "thread" } });
    case "thread/resume":
      if (params.threadId === "busy") return fail("thread busy already has an active writer");
      if (archived && params.threadId === "archived") return fail("session " + params.threadId + " is archived");
      assert(!resumed);
      resumed = true;
      record(method);
      return reply({ thread: { id: params.threadId } });
    case "thread/unarchive":
      archived = false;
      return reply({});
    case "model/list":
      assert(++modelPages <= 2);
      return params.cursor
        ? reply({ data: [{ id: "second", model: "second", displayName: "Second" }], nextCursor: null })
        : reply({ data: [{ id: "first-card", model: "first", displayName: "First" }], nextCursor: "next" });
    case "thread/unsubscribe":
      record(method);
      resumed = false;
      notify("thread/closed", { threadId: params.threadId });
      return reply({ status: "unsubscribed" });
    case "turn/interrupt":
      reply({});
      return notify("turn/completed", { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } });
    case "turn/start": {
      if (params.input[0].text === "exit") process.exit(17);
      const turn = { id: "turn-" + ++turns, status: "inProgress" };
      assert.equal(params.approvalPolicy, "never");
      assert.deepEqual(params.sandboxPolicy, { type: "dangerFullAccess" });
      assert.equal(params.summary, "auto");
      assert.equal(params.effort, "high");
      assert.deepEqual(params.additionalContext.chunky, { kind: "application", value: "Chunky instructions" });
      assert.deepEqual(params.input[1], { type: "image", url: "data:image/png;base64,YQ==" });
      const context = { threadId: params.threadId, turnId: turn.id };
      notify("turn/started", { threadId: params.threadId, turn });
      notify("item/agentMessage/delta", { ...context, threadId: "other-thread", delta: "wrong thread" });
      notify("item/agentMessage/delta", { ...context, turnId: "old-turn", delta: "wrong turn" });
      if (params.input[0].text === "interrupt") {
        notify("item/agentMessage/delta", { ...context, itemId: "answer", delta: "partial" });
        return reply({ turn });
      }
      notify("item/reasoning/summaryTextDelta", { ...context, itemId: "reason", delta: "Thinking" });
      notify("item/started", { ...context, item: { type: "commandExecution", id: "cmd", command: "pwd", cwd: params.cwd } });
      notify("item/commandExecution/outputDelta", { ...context, itemId: "cmd", delta: "path" });
      notify("item/completed", { ...context, item: { type: "commandExecution", id: "cmd", command: "pwd", status: "completed", exitCode: 0, aggregatedOutput: "path" } });
      notify("item/completed", { ...context, item: { type: "mcpToolCall", id: "mcp", server: "chunky", tool: "example", status: "failed", arguments: { task: "foo" }, error: { message: "failed call" } } });
      notify("item/agentMessage/delta", { ...context, itemId: "answer", delta: "PONG" });
      notify("item/completed", { ...context, item: { type: "agentMessage", id: "answer", text: "PONG" } });
      for (const inputTokens of [10, 20]) {
        const last = { inputTokens, outputTokens: 7, cachedInputTokens: 3, cacheWriteInputTokens: 0, reasoningOutputTokens: 2 };
        notify("thread/tokenUsage/updated", { ...context, tokenUsage: { last, total: { inputTokens: 999 } } });
      }
      reply({ turn });
      pendingCompletion = { threadId: params.threadId, turn: { ...turn, status: "completed" } };
      return send({ id: "permission", method: "item/permissions/requestApproval", params: { ...context, permissions: { network: { enabled: true }, fileSystem: null } } });
    }
    default:
      throw new Error("Unexpected method: " + method);
  }
});
`, { mode: 0o755 })
})

afterEach(() => {
  codexDriver.shutdown?.()
  if (originalPath === undefined) delete process.env.PATH
  else process.env.PATH = originalPath
  rmSync(fixture, { recursive: true, force: true })
})

function turn(events: AgentEvent[], overrides: Partial<HarnessTurnRequest> = {}) {
  return codexDriver.runTurn({
    sessionId: "session",
    resumeId: null,
    workspace: fixture,
    prompt: "Say PONG",
    selection: { provider: "codex-cli", effort: "high" },
    images: [{ base64: "YQ==", mediaType: "image/png" }],
    systemAppend: "Chunky instructions",
    mcp: { url: "http://127.0.0.1:1234/mcp", token: "test", headers: { Authorization: "Bearer test" } },
    emit: (event) => events.push(event),
    signal: new AbortController().signal,
    ...overrides,
  })
}

test("translates early Codex notifications for only the active turn", async () => {
  const events: AgentEvent[] = []
  expect(await turn(events)).toEqual({ nativeSessionId: "thread", finalText: "PONG" })
  expect(events).toEqual([
    { type: "reasoning.start" },
    { type: "reasoning.delta", text: "Thinking" },
    { type: "reasoning.end" },
    { type: "tool.start", id: "cmd", name: "bash", input: { command: "pwd", cwd: fixture } },
    { type: "tool.progress", id: "cmd", chunk: "path" },
    { type: "tool.end", id: "cmd", ok: true, output: "path" },
    { type: "tool.start", id: "mcp", name: "mcp:chunky.example", input: { task: "foo" } },
    { type: "tool.end", id: "mcp", ok: false, output: "failed call" },
    { type: "message.start", role: "assistant" },
    { type: "message.delta", text: "PONG" },
    { type: "usage.update", usage: { inputTokens: 17, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 0, reasoningTokens: 2 } },
    { type: "message.end", reason: "complete" },
  ])
})

test("resumes archived threads and reports an active writer conflict", async () => {
  expect(await turn([], { resumeId: "archived" })).toEqual({ nativeSessionId: "archived", finalText: "PONG" })
  expect(await turn([], { resumeId: "archived" })).toEqual({ nativeSessionId: "archived", finalText: "PONG" })
  const errors: AgentEvent[] = []
  await turn(errors, { resumeId: "busy" })
  expect(errors).toContainEqual({ type: "error", message: expect.stringContaining("another Codex client") })
})

test("interrupts a native turn and retains the partial answer", async () => {
  const abort = new AbortController()
  const events: AgentEvent[] = []
  const result = await turn(events, {
    prompt: "interrupt",
    signal: abort.signal,
    emit: (event) => {
      events.push(event)
      if (event.type === "message.delta") abort.abort()
    },
  })
  expect(result).toEqual({ nativeSessionId: "thread", finalText: "partial" })
  expect(events.at(-1)).toEqual({ type: "message.end", reason: "interrupted" })
})

test("unloads a disposed thread so it can resume again", async () => {
  expect(await turn([], { resumeId: "archived" })).toEqual({ nativeSessionId: "archived", finalText: "PONG" })
  codexDriver.dispose?.("session")
  expect(await turn([], { resumeId: "archived" })).toEqual({ nativeSessionId: "archived", finalText: "PONG" })
  expect(readFileSync(join(fixture, "thread-requests"), "utf8").trim().split("\n")).toEqual([
    "thread/resume", "thread/unsubscribe", "thread/resume",
  ])
})

test("starts a new app-server on the next turn after process exit", async () => {
  const events: AgentEvent[] = []
  expect(await turn(events, { prompt: "exit" })).toEqual({ nativeSessionId: "thread", finalText: "" })
  expect(events).toContainEqual({ type: "error", message: expect.stringContaining("exited (17)") })
  expect(await turn([], { resumeId: "thread" })).toEqual({ nativeSessionId: "thread", finalText: "PONG" })
})

test("paginates models and caches the catalog", async () => {
  const { resetCodexModelCacheForTests } = await import("./codex.ts")
  resetCodexModelCacheForTests()
  const expected = [
    { id: "first", name: "First", reasoning: true },
    { id: "second", name: "Second", reasoning: true },
  ]
  expect(await codexDriver.listModels()).toEqual(expected)
  expect(await codexDriver.listModels()).toEqual(expected)
})
