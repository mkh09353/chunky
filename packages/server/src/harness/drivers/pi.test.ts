import { describe, expect, test } from "bun:test"
import { translatePiEvent } from "./pi.ts"

describe("Pi RPC events", () => {
  test("translates assistant deltas without replaying the full partial message", () => {
    expect(translatePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "thinking" },
    })).toEqual({ type: "reasoning", delta: "thinking" })
    expect(translatePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "answer" },
    })).toEqual({ type: "text", delta: "answer" })
    expect(translatePiEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_end" },
    })).toBeUndefined()
  })

  test("uses tool call ids, cumulative progress and text results", () => {
    const tool = { toolCallId: "call-1", toolName: "bash" }
    const content = [{ type: "text", text: "stdout" }, { type: "text", text: "stderr" }]
    expect(translatePiEvent({ ...tool, type: "tool_execution_start", args: { command: "pwd" } }))
      .toEqual({ type: "toolStart", id: "call-1", name: "bash", input: { command: "pwd" } })
    expect(translatePiEvent({ ...tool, type: "tool_execution_update", partialResult: { content } }))
      .toEqual({ type: "toolProgress", id: "call-1", snapshot: "stdout\nstderr" })
    expect(translatePiEvent({ ...tool, type: "tool_execution_end", result: { content }, isError: true }))
      .toEqual({ type: "toolEnd", id: "call-1", name: "bash", output: "stdout\nstderr", ok: false })
  })

  test("reads terminal provider errors from the last assistant message", () => {
    expect(translatePiEvent({
      type: "agent_end",
      messages: [
        { role: "assistant", stopReason: "error", errorMessage: "rate limited" },
        { role: "assistant", stopReason: "stop" },
      ],
    })).toEqual({ type: "end" })
    expect(translatePiEvent({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "error", errorMessage: "rate limited" }],
    })).toEqual({ type: "end", error: "rate limited" })
    expect(translatePiEvent({ type: "extension_error", error: "hook failed" }))
      .toEqual({ type: "error", message: "hook failed" })
  })
})
