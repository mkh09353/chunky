// The orchestration tools for Chunky's own runtimes (LangChain loop and the
// Anthropic-SDK in-process MCP server). Same definitions as the harness MCP
// endpoint; the caller session is resolved from the run's thread id.
import { tool } from "@langchain/core/tools"
import { z } from "zod"
import { sessionForThread } from "../thread-context.ts"
import { ORCHESTRATION_TOOLS, type OrchestrationTool } from "./tool-registry.ts"

function callerSession(config: unknown): string | null {
  const threadId = (config as any)?.configurable?.thread_id as string | undefined
  return sessionForThread(threadId) ?? threadId ?? null
}

function toLangchain(def: OrchestrationTool) {
  return tool(
    async (input: Record<string, unknown>, config?: unknown) => {
      try {
        return await def.handler({ sessionId: callerSession(config) }, input)
      } catch (err) {
        return `Error: ${(err as Error)?.message ?? String(err)}`
      }
    },
    { name: def.name, description: def.description, schema: z.object(def.shape) },
  )
}

let tools: ReturnType<typeof toLangchain>[] | undefined

/** Build on first use, once both the agent and orchestration registry are initialized. */
export function orchestrationLangchainTools() {
  return tools ??= ORCHESTRATION_TOOLS.map(toLangchain)
}
