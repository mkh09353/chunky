import type { ModelInfo } from "../../providers/models-catalog.ts"
import { captureOutput, findBinary } from "../jsonrpc.ts"
import { createAcpDriver } from "./acp.ts"

const MODEL_CACHE_MS = 10 * 60_000
let modelCache: { binary: string; expires: number; result: Promise<ModelInfo[]> } | undefined

async function findCursor(): Promise<string | null> {
  const cursor = await findBinary(["cursor-agent", "agent"])
  if (!cursor || !cursor.endsWith("/agent")) return cursor
  // "agent" is also installed by other providers. Cursor releases use a date-based version.
  const version = await captureOutput(cursor, ["--version"])
  return /^(?:cursor(?: agent)?\s+)?20\d{2}\.\d{2}\.\d{2}-[a-z\d]+\b/i.test(version ?? "") ? cursor : null
}

export function parseCursorModels(output: string | null): ModelInfo[] {
  const models = new Map<string, ModelInfo>()
  for (const line of (output ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n")) {
    // Cursor prints one id and display name per line, alongside headings and hints.
    const match = line.trim().match(/^(?:[-*]\s+)?([a-z0-9][a-z0-9._-]*(?:\[[^\]]+\])?)\s+(?:[-—:]\s+|\s+)(.+)$/)
    if (!match) continue
    const [, id, name] = match
    models.set(id!, { id: id!, name: name!.trim(), reasoning: false })
  }
  return [...models.values()]
}

function listCursorModels(binary: string): Promise<ModelInfo[]> {
  if (modelCache?.binary === binary && modelCache.expires > Date.now()) return modelCache.result
  const result = (async () => {
    const models = parseCursorModels(await captureOutput(binary, ["models"]))
    return models.length ? models : parseCursorModels(await captureOutput(binary, ["--list-models"]))
  })()
  modelCache = { binary, expires: Date.now() + MODEL_CACHE_MS, result }
  return result
}

export const cursorDriver = createAcpDriver({
  id: "cursor",
  providerId: "cursor",
  label: "Cursor Agent",
  installHint: "Install with `curl https://cursor.com/install -fsS | bash`, then `cursor-agent login`.",
  binaryNames: ["cursor-agent", "agent"],
  findBinary: findCursor,
  args: ["acp"],
  authMethodId: "cursor_login",
  // A rejected session setup can leave Cursor using an unauthenticated tier
  // even after authenticate succeeds. Authenticate before the first setup.
  authenticateEagerly: true,
  async detectAuth(binary) {
    const status = await captureOutput(binary, ["status"])
    if (/\bnot logged in\b|authentication required|not authenticated/i.test(status ?? "")) {
      return { auth: "missing", detail: "Run `cursor-agent login` to sign in." }
    }
    if (/\blogged in\b|login successful/i.test(status ?? "")) return { auth: "ok" }
    return { auth: "unknown", detail: "Cursor sign-in could not be confirmed with `cursor-agent status`." }
  },
  listModels: listCursorModels,
  resolveModel(model, choices) {
    // Cursor ACP accepts its advertised parameterized values. The CLI also
    // prints aliases such as "auto" and bare model names.
    if (choices.some(({ value }) => value === model)) return model
    return choices.find(({ name }) => name.toLowerCase() === model.toLowerCase())?.value ?? model
  },
})
