// Shared shape of an agent-facing Chunky tool (see tool-registry.ts).
import type { z } from "zod"

export interface OrchestrationContext {
  /** The calling session (null for anonymous/system callers). */
  sessionId: string | null
  threadId?: string
}

export interface OrchestrationTool {
  name: string
  description: string
  shape: Record<string, z.ZodTypeAny>
  readOnly?: boolean
  handler: (ctx: OrchestrationContext, args: any) => Promise<string>
}

/** A REST route handler for the app; returns null when the request isn't its own. */
export type RouteHandler = (req: Request, url: URL, json: (body: unknown, status?: number) => Response) => Promise<Response | null>
