import type { SecretField } from "@chunky/protocol"
import { z } from "zod"
import { isIncognitoSession } from "../../incognito.ts"
import { answerSecretRequest, requestSecret } from "../../secret-requests.ts"
import { deleteSecret, listSecrets } from "../../secret-store.ts"
import { sessionIsRunning } from "../../session-bus.ts"
import { cancelUsageHold, listUsageHolds, resumeUsageHold } from "../../usage-holds.ts"
import type { OrchestrationTool, RouteHandler } from "../tool-types.ts"

const field = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
  label: z.string().trim().min(1).max(120),
  secret: z.boolean().optional(),
  placeholder: z.string().max(160).optional(),
})

export const TOOLS: OrchestrationTool[] = [
  {
    name: "request_secret",
    description: "Ask the user for secrets in a private desktop card. Ask for one value per single-line input and never combine several values in one field. Use ref delivery for MCP settings header/env values. Use file delivery for a shell command that reads the file privately. Never ask for a secret in chat or echo a secret.",
    shape: {
      label: z.string().trim().min(1).max(120),
      reason: z.string().trim().min(1).max(1000),
      fields: z.array(field).min(1).max(10).optional(),
      delivery: z.enum(["ref", "file"]).optional(),
      url: z.url({ protocol: /^https?$/ }).optional().describe("Optional sign-in page. The user chooses whether to open it."),
      timeout_ms: z.number().int().positive().max(900_000).optional(),
    },
    async handler({ sessionId }, args) {
      if (!sessionId || !sessionIsRunning(sessionId)) throw new Error("request_secret requires an active session.")
      const delivery = args.delivery ?? "ref"
      if (delivery === "ref" && isIncognitoSession(sessionId)) throw new Error("Use file delivery in an incognito session.")
      const fields: SecretField[] = args.fields ?? [{ name: "value", label: args.label }]
      if (new Set(fields.map(({ name }) => name)).size !== fields.length) throw new Error("Field names must be unique.")
      const result = await requestSecret({
        sessionId, label: args.label, reason: args.reason, fields, delivery, url: args.url,
        timeoutMs: args.timeout_ms ?? 600_000,
      })
      if (result === "cancelled") return "The user cancelled the private secret request."
      if (result === "timeout") return "The private secret request timed out."
      const instructions = delivery === "file"
        ? 'Read each file only inside the command that needs its value. To remove it as it is read, use command substitution with exec 3< "$path" && rm -- "$path" && cat <&3. Unused files expire after 15 minutes. Never print the value, enable shell tracing, or include it in chat.'
        : "Use these opaque references in settings.mcpServers header or environment values. Never read, print, or echo the secret value."
      return JSON.stringify({ [delivery === "file" ? "files" : "refs"]: result, instructions })
    },
  },
  {
    name: "list_secrets", readOnly: true, description: "List the IDs and labels of stored secrets. Values are private.",
    shape: {},
    async handler() { return JSON.stringify({ secrets: listSecrets() }) },
  },
  {
    name: "delete_secret", description: "Delete one stored secret by its ID. Any settings using it will need a new reference.",
    shape: { id: z.string().uuid() },
    async handler(_context, { id }) { return deleteSecret(id) ? "Secret deleted." : "Secret not found." },
  },
  {
    name: "usage_holds", readOnly: true, description: "List sessions currently held by provider usage limits and their scheduled resume times.",
    shape: {},
    async handler() { return JSON.stringify({ holds: listUsageHolds() }) },
  },
]

export const ROUTES: RouteHandler[] = [
  async (req, url, json) => {
    const { pathname } = url
    const pending = /^\/api\/secrets\/requests\/([^/]+)$/.exec(pathname)
    if (pending && req.method === "POST") {
      const error = answerSecretRequest(pending[1]!, await req.json().catch(() => null))
      return error ? json({ error: error.error }, error.status) : json({ ok: true })
    }
    if (pathname === "/api/secrets" && req.method === "GET") return json({ secrets: listSecrets() })
    const secret = /^\/api\/secrets\/([^/]+)$/.exec(pathname)
    if ((secret || pathname === "/api/secrets") && req.method === "DELETE") {
      const id = secret?.[1] ?? (await req.json().catch(() => null) as { id?: unknown } | null)?.id
      if (typeof id !== "string") return json({ error: "Secret ID is required." }, 400)
      return deleteSecret(id) ? json({ ok: true }) : json({ error: "Secret not found." }, 404)
    }
    if (pathname === "/api/holds" && req.method === "GET") return json({ holds: listUsageHolds() })
    const hold = /^\/api\/holds\/([^/]+)\/(resume-now|cancel)$/.exec(pathname)
    if (hold && req.method === "POST") {
      const sessionId = hold[1]!
      const ok = hold[2] === "cancel" ? cancelUsageHold(sessionId) : await resumeUsageHold(sessionId)
      return ok ? json({ ok: true }) : json({ error: "Usage hold not found." }, 404)
    }
    return null
  },
]
