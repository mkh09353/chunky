// The orchestration tools for Chunky's own runtimes (LangChain loop and the
// Anthropic-SDK in-process MCP server). Same definitions as the harness MCP
// endpoint; the caller session is resolved from the run's thread id.
import { tool } from "@langchain/core/tools"
import { z } from "zod"
import { sessionForThread } from "../thread-context.ts"
import { ORCHESTRATION_TOOLS, type OrchestrationTool } from "./tool-registry.ts"

function toLangchain(def: OrchestrationTool) {
  return tool(
    async (input: Record<string, unknown>, config?: unknown) => {
      try {
        const threadId = (config as any)?.configurable?.thread_id as string | undefined
        return await def.handler({ sessionId: sessionForThread(threadId) ?? threadId ?? null, threadId }, input)
      } catch (err) {
        return `Error: ${(err as Error)?.message ?? String(err)}`
      }
    },
    { name: def.name, description: def.description, schema: z.object(def.shape) },
  )
}

let built: ReturnType<typeof toLangchain>[] | undefined
/** Built on first use (tool objects are stateless; identity comes from config).
 *  Lazy because agent.ts → here → tool-registry → features can form an import
 *  cycle, and evaluating ORCHESTRATION_TOOLS at module load then depends on
 *  which module happened to be imported first. */
export function orchestrationLangchainTools(): ReturnType<typeof toLangchain>[] {
  built ??= ORCHESTRATION_TOOLS.map(toLangchain)
  return built
}
