// Every agent-facing Chunky tool, from the core orchestration set plus each
// feature module. Consumers (MCP endpoint, LangChain loop, Anthropic SDK
// runtime) import from here only.
import type { OrchestrationTool, RouteHandler } from "./tool-types.ts"
import { CORE_TOOLS } from "./tools.ts"
import * as hitl from "./features/hitl.ts"
import * as mcpSurface from "./features/mcp-surface.ts"
import * as lifecycle from "./features/lifecycle.ts"
import * as secrets from "./features/secrets.ts"
import * as previews from "./features/previews.ts"

const FEATURES = [hitl, mcpSurface, lifecycle, secrets, previews]

export const ORCHESTRATION_TOOLS: OrchestrationTool[] = [...CORE_TOOLS, ...FEATURES.flatMap((f) => f.TOOLS)]
export const FEATURE_ROUTES: RouteHandler[] = FEATURES.flatMap((f) => f.ROUTES)
export const ORCHESTRATION_TOOL_NAMES = new Set(ORCHESTRATION_TOOLS.map((t) => t.name))

export function orchestrationTool(name: string): OrchestrationTool | undefined {
  return ORCHESTRATION_TOOLS.find((t) => t.name === name)
}

export type { OrchestrationContext, OrchestrationTool, RouteHandler } from "./tool-types.ts"
