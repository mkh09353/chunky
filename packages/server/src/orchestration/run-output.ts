import { randomUUID } from "node:crypto"
import Ajv from "ajv"
import Ajv2019 from "ajv/dist/2019.js"
import Ajv2020 from "ajv/dist/2020.js"
import addFormats from "ajv-formats"
import { z } from "zod"
import { deliverToSession } from "../session-bus.ts"
import { RunOutputs } from "./db.ts"

const LIMIT = 32_000
const options = { allErrors: true, strict: false, addUsedSchema: false, strictNumbers: true }
const draft7 = addFormats(new Ajv(options))
const draft2019 = addFormats(new Ajv2019(options))
const draft2020 = addFormats(new Ajv2020(options))
const active = new Map<string, string>()

function compile(schema: Record<string, unknown>) {
  const version = typeof schema.$schema === "string" ? schema.$schema.replace(/#$/, "") : schema.$schema
  const validator = version === "https://json-schema.org/draft/2020-12/schema" || version == null
    ? draft2020
    : version === "https://json-schema.org/draft/2019-09/schema" ? draft2019 : draft7
  try { return validator.compile(schema) } finally { validator.removeSchema(schema) }
}

export function validateOutputSchema(schema: Record<string, unknown>): void {
  if (JSON.stringify(schema).length > LIMIT) throw new Error(`output_schema exceeds ${LIMIT} characters`)
  try { compile(schema) } catch (err) { throw new Error(`Invalid output_schema: ${(err as Error).message.slice(0, 2000)}`) }
}

export const outputSchemaField = z.record(z.string(), z.unknown()).optional()
  .describe("JSON Schema object (up to 32,000 characters). The run must call submit_output with a matching result.")

function instructions(schema: Record<string, unknown>): string {
  return [
    "<output_instructions>",
    "A program reads the result of this run. When you finish, call submit_output once with json set to JSON text matching this JSON Schema:",
    JSON.stringify(schema),
    "If you could not finish, still submit using fields that describe the outcome. If the tool rejects the submission, correct the reported errors and try again.",
    "</output_instructions>",
  ].join("\n")
}

export function deliverWithOutput(
  sessionId: string,
  message: { prompt: string; shown: string; from: string; beforeStart?: () => void },
  schema?: Record<string, unknown>,
  taskId?: string,
  restart = false,
) {
  if (!schema) return { ...deliverToSession(sessionId, message, restart), outputId: undefined }
  const outputId = randomUUID()
  RunOutputs.create(outputId, sessionId, schema, taskId)
  try {
    const result = deliverToSession(sessionId, {
      ...message, prompt: `${message.prompt}\n\n${instructions(schema)}`, outputId,
    }, restart)
    const done = result.done.finally(() => RunOutputs.markMissing(outputId))
    return { ...result, done, outputId }
  } catch (err) {
    RunOutputs.remove(outputId)
    throw err
  }
}

export function activateRunOutput(sessionId: string, outputId: string): () => void {
  active.set(sessionId, outputId)
  return () => { if (active.get(sessionId) === outputId) active.delete(sessionId) }
}

export function outputRetryPrompt(outputId: string | undefined): string | undefined {
  const run = outputId ? RunOutputs.get(outputId) : null
  if (run?.status !== "pending") return
  return `You must call submit_output before finishing.\n\n${instructions(run.schema)}`
}

export function submitRunOutput(sessionId: string, json: string): string {
  const id = active.get(sessionId)
  const run = id ? RunOutputs.get(id) : null
  if (!run || run.status === "missing") throw new Error("This run did not request structured output.")
  if (run.status === "submitted") throw new Error("Structured output was already submitted for this run.")
  let value: unknown
  try { value = JSON.parse(json) } catch { throw new Error("json must contain valid JSON text.") }
  const validate = compile(run.schema)
  if (!validate(value)) {
    const details = validate.errors?.map((e) => {
      const extra = e.keyword === "additionalProperties" ? ` (${e.params.additionalProperty})` : ""
      return `${e.instancePath || "/"} ${e.message}${extra}`
    }).join("\n").slice(0, 2000)
    throw new Error(`The result does not match output_schema.\n${details}`)
  }
  if (!RunOutputs.submit(run.id, json)) throw new Error("This run no longer accepts output.")
  return "Structured output submitted."
}
