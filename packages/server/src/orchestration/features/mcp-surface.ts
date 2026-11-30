// Feature stream "mcp-surface": its agent-facing tools and REST routes. Filled in by
// the mcp-surface work; tool-registry.ts and routes.ts pick these up automatically.
import type { OrchestrationTool, RouteHandler } from "../tool-types.ts"

export const TOOLS: OrchestrationTool[] = []
export const ROUTES: RouteHandler[] = []
