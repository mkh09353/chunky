// Feature stream "hitl": its agent-facing tools and REST routes. Filled in by
// the hitl work; tool-registry.ts and routes.ts pick these up automatically.
import type { OrchestrationTool, RouteHandler } from "../tool-types.ts"

export const TOOLS: OrchestrationTool[] = []
export const ROUTES: RouteHandler[] = []
