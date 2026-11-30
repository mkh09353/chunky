import { homedir } from "node:os"
import type { StructuredTool } from "@langchain/core/tools"
import type { RunnableConfig } from "@langchain/core/runnables"
import type { AgentEvent } from "@chunky/protocol"
import { z } from "zod"
import { ORCHESTRATION_TOOLS } from "../tool-registry.ts"
import { hasAppZoo } from "../../app-zoo.ts"
import { emitToSession } from "../../session-bus.ts"
import { Store } from "../../store.ts"
import { threadContextFor } from "../../thread-context.ts"
import { getDelegateStatusTool } from "../../tools/get-delegate-status.ts"
import { goalTools } from "../../tools/goal.ts"
import { manageModels } from "../../tools/manage-models.ts"
import { manageProvidersTool } from "../../tools/manage-providers.ts"
import { manageSkillReposTool } from "../../tools/manage-skill-repos.ts"
import { monitor } from "../../tools/monitor.ts"
import { notes } from "../../tools/notes.ts"
import { papercut } from "../../tools/papercut.ts"
import { rateDelegate } from "../../tools/rate-delegate.ts"
import { recall } from "../../tools/recall.ts"
import { remember } from "../../tools/remember.ts"
import { request_api_key } from "../../tools/request-api-key.ts"
import { asToolRunResult } from "../../tools/result.ts"
import { review } from "../../tools/review.ts"
import { shipGoal } from "../../tools/ship.ts"
import { sidekick } from "../../tools/sidekick.ts"
import { skillTools } from "../../tools/skills.ts"
import { stopDelegateTool } from "../../tools/stop-delegate.ts"
import { getTaskOutput, killTask } from "../../tools/task.ts"
import { updateTodos } from "../../tools/todos.ts"
import { workflow } from "../../tools/workflow.ts"
import { zooTools } from "../../tools/zoo.ts"
import { submitRunOutput } from "../run-output.ts"
import type { OrchestrationContext, OrchestrationTool, RouteHandler } from "../tool-types.ts"

export const ROUTES: RouteHandler[] = []

export const TOOLS: OrchestrationTool[] = [{
  name: "submit_output",
  description: "Submit the requested structured output for your current run. Pass JSON text that matches the output_schema. Call once when done, or correct and retry on validation errors.",
  shape: { json: z.string().describe("The result as JSON text.") },
  async handler({ sessionId, threadId }, { json }) {
    if (!sessionId || (threadId && threadId !== sessionId)) throw new Error("Only the run's lead thread may submit its output.")
    return submitRunOutput(sessionId, json)
  },
}]

const readOnly = new Set([
  "get_goal", "recall", "get_delegate_status", "get_task_output", "search_skills", "load_skill",
  "zoo_board", "zoo_search", "zoo_get_idea", "zoo_get_item",
])

// Both native runtimes already register these tool objects. Only the HTTP MCP
// transport needs this adapter.
const nativeTools: StructuredTool<z.ZodObject, any, any>[] = [
  ...goalTools, updateTodos, notes, remember, recall, review, sidekick, getDelegateStatusTool,
  stopDelegateTool, rateDelegate, workflow, monitor, getTaskOutput, killTask, ...skillTools,
  shipGoal, papercut, manageModels, manageProvidersTool, manageSkillReposTool, request_api_key,
  ...zooTools,
]

const bridge = nativeTools.map((tool): OrchestrationTool => ({
  name: tool.name,
  description: tool === notes
    ? "Read, write, append, list, or search private notes in this session. Notes are durable and paths are virtual."
    : tool.description,
  shape: tool.schema.shape,
  readOnly: readOnly.has(tool.name),
  async handler({ sessionId }, args) {
    if (!sessionId || !threadContextFor(sessionId)) throw new Error(`${tool.name} requires an active session run.`)
    const emit = (event: AgentEvent) => emitToSession(sessionId, event)
    const config: RunnableConfig = { configurable: {
      thread_id: sessionId,
      workspace: Store.workspaceOf(sessionId) ?? homedir(),
      emitToolProgress: (id: string, chunk: string) => emit({ type: "tool.progress", id, chunk }),
      emitSessionEvent: emit,
    } }
    const result = asToolRunResult(await tool.invoke(args, config))
    if (!result.ok || /^error:/i.test(result.promptText)) throw new Error(result.promptText)
    return result.promptText
  },
}))

function availableBridge() {
  const zoo = hasAppZoo()
  return zoo ? bridge : bridge.filter(({ name }) => !name.startsWith("zoo_"))
}

const inputSchemas = new WeakMap<OrchestrationTool, Record<string, unknown>>()

export function mcpInputSchema(tool: OrchestrationTool): Record<string, unknown> {
  const cached = inputSchemas.get(tool)
  if (cached) return cached
  const { $schema, ...schema } = z.toJSONSchema(z.object(tool.shape), {
    target: "draft-7", io: "input", unrepresentable: "any",
  })
  inputSchemas.set(tool, schema)
  return schema
}

export function parseToolArguments(tool: OrchestrationTool, args: unknown) {
  const parsed = z.object(tool.shape).safeParse(args)
  if (!parsed.success) throw new Error(`invalid arguments: ${parsed.error.message}`)
  return parsed.data
}

const deferredNames = new Set(["get_goal", "create_goal", "goal_complete", "goal_blocked", "update_todos"])

/** Registry tools listed up front in deferred mode; every other registry tool
 *  (browser, schedules, persona admin, queue, …) is found via chunky_tool_search. */
export const DEFERRED_CORE = new Set([
  "orchestrator_capabilities", "delegate_task", "task_status", "task_cancel", "task_list",
  "thread_launch", "thread_list", "thread_search", "thread_read", "thread_send", "thread_wait",
  "workspace_status", "ask_user", "pending_request", "submit_output", "html_render",
  "persona_post_update", "persona_memory",
])

/** Everything reachable through search/call: bridged native tools plus the
 *  registry tools that deferred mode doesn't list. Read at call time, so the
 *  registry ↔ feature import cycle is harmless. */
function searchable(): OrchestrationTool[] {
  return [...availableBridge(), ...ORCHESTRATION_TOOLS.filter((t) => !DEFERRED_CORE.has(t.name))]
}
const search: OrchestrationTool = {
  name: "chunky_tool_search",
  description: "Find additional Chunky tools (browser control, schedules, notes, skills, review, sidekick, workflows, persona admin, queue, thread organize, …) by name or keyword. Returns tool names, descriptions and JSON input schemas for use with chunky_tool_call.",
  readOnly: true,
  shape: { query: z.string().max(500).describe("Tool name or keywords, such as notes, sidekick, or skills.") },
  async handler(_ctx, { query }) {
    const terms = (query as string).toLowerCase().match(/[a-z0-9]+/g) ?? []
    const matches = searchable().filter((tool) => {
      const searchable = `${tool.name} ${tool.description}`.toLowerCase()
      return terms.every((term) => searchable.includes(term))
    })
    return JSON.stringify(matches.map((tool) => ({
      name: tool.name, description: tool.description, inputSchema: mcpInputSchema(tool),
    })))
  },
}

const call: OrchestrationTool = {
  name: "chunky_tool_call",
  description: "Call a Chunky tool found by chunky_tool_search. Pass its exact name and an arguments object matching its input schema.",
  shape: { name: z.string(), arguments: z.record(z.string(), z.unknown()) },
  async handler(ctx: OrchestrationContext, { name, arguments: args }) {
    const tool = searchable().find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`Unknown Chunky tool: ${name}`)
    return tool.handler(ctx, parseToolArguments(tool, args))
  },
}

export type McpExposure = "full" | "deferred"

export function harnessTools(exposure: McpExposure): OrchestrationTool[] {
  const tools = availableBridge()
  return exposure === "full" ? tools : [...tools.filter(({ name }) => deferredNames.has(name)), search, call]
}
