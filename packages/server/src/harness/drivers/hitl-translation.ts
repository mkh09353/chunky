import type { PendingQuestion, RequestAnswers } from "@chunky/protocol"
import type { HarnessTurnRequest } from "../types.ts"

type Ask = NonNullable<HarnessTurnRequest["ask"]>
type CodexQuestion = { id: string; question: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label: string }> | null }

export async function codexUserInput(questions: CodexQuestion[], ask: Ask, signal?: AbortSignal) {
  const { answers } = await ask({
    kind: "question",
    questions: questions.map((q) => ({
      id: q.id, prompt: q.question, options: q.options?.map((o) => o.label),
      allowFreeText: q.isOther || !q.options?.length, sensitive: q.isSecret,
    })),
  }, signal)
  return { answers: Object.fromEntries(Object.entries(answers ?? {}).map(([id, answers]) => [id, { answers }])) }
}

type Option = { const: string; title: string }
type Field = {
  type: string
  title?: string
  description?: string
  enum?: string[]
  enumNames?: string[]
  oneOf?: Option[]
  items?: { enum?: string[]; anyOf?: Option[] }
  minimum?: number | null
  maximum?: number | null
  minLength?: number | null
  maxLength?: number | null
  minItems?: number | null
  maxItems?: number | null
}

function schemaOptions(field: Field): Option[] | undefined {
  return field.oneOf ?? field.items?.anyOf ??
    (field.enum ?? field.items?.enum)?.map((value, i) => ({ const: value, title: field.enumNames?.[i] ?? value })) ??
    (field.type === "boolean" ? [{ const: "true", title: "Yes" }, { const: "false", title: "No" }] : undefined)
}

export async function codexElicitation(params: {
  message: string; mode?: string; url?: string
  requestedSchema?: { properties?: Record<string, Field>; required?: string[] | null }
}, ask: Ask, signal?: AbortSignal) {
  const declined = { action: "decline", content: null, _meta: null }
  if (params.mode === "url") {
    const { status, answers } = await ask({
      kind: "elicitation", title: params.message,
      questions: [{ id: "confirm", prompt: `Continue with this URL? ${params.url ?? ""}`, options: ["Continue", "Decline"], allowFreeText: false }],
    }, signal)
    if (status === "cancelled") return { ...declined, action: "cancel" }
    return answers?.confirm?.[0] === "Continue" ? { ...declined, action: "accept" } : declined
  }
  if (!params.requestedSchema?.properties) return declined
  const fields = Object.entries(params.requestedSchema.properties)
  if (fields.some(([, f]) => !["string", "array", "boolean", "integer", "number"].includes(f.type) ||
    (f.type === "array" && !schemaOptions(f)))) return declined
  const questions: PendingQuestion[] = fields.map(([id, field]) => {
    const options = schemaOptions(field)
    return {
      id,
      prompt: [field.title || id, field.description].filter(Boolean).join(" — "),
      options: options?.map((o) => o.title),
      multiSelect: field.type === "array",
      allowFreeText: !options,
      required: params.requestedSchema?.required?.includes(id) ?? false,
    }
  })
  function content(answers: RequestAnswers) {
    return Object.fromEntries(fields.flatMap<[string, string | string[] | number | boolean]>(([id, field]) => {
      if (!Object.hasOwn(answers, id)) return []
      const selected = answers[id]!
      const options = schemaOptions(field)
      const values = selected.map((v) => options?.find((o) => o.title === v)?.const ?? v)
      const value = values[0] ?? ""
      function checkLength(length: number, min?: number | null, max?: number | null) {
        if ((min != null && length < min) || (max != null && length > max)) throw new Error(`Invalid answer length for "${id}"`)
      }
      if (field.type === "array") {
        checkLength(values.length, field.minItems, field.maxItems)
        return [[id, values]]
      }
      if (field.type === "boolean") return [[id, value === "true"]]
      if (field.type === "number" || field.type === "integer") {
        const n = Number(value)
        if (!value.trim() || !Number.isFinite(n) || (field.type === "integer" && !Number.isInteger(n)) ||
            (field.minimum != null && n < field.minimum) || (field.maximum != null && n > field.maximum)) {
          throw new Error(`Enter a valid ${field.type} for "${id}"`)
        }
        return [[id, n]]
      }
      checkLength([...value].length, field.minLength, field.maxLength)
      return [[id, value]]
    }))
  }
  const result = await ask({ kind: "elicitation", title: params.message, questions }, signal, content)
  if (result.status === "cancelled") return { ...declined, action: "cancel" }
  return result.answers ? { ...declined, action: "accept", content: content(result.answers) } : declined
}

export async function claudeUserInput(input: Record<string, unknown>, ask: Ask, signal?: AbortSignal) {
  const native = input.questions as Array<{ question: string; multiSelect?: boolean; options?: Array<{ label: string }> }> | undefined
  if (!native?.length) return null
  const { answers } = await ask({
    kind: "question",
    questions: native.map((q, i) => ({
      id: String(i + 1), prompt: q.question, options: q.options?.map((o) => o.label),
      multiSelect: q.multiSelect, allowFreeText: true,
    })),
  }, signal)
  if (!answers) return null
  return { ...input, answers: Object.fromEntries(native.map((q, i) => [q.question, answers[String(i + 1)]?.join(", ") ?? ""])) }
}

export async function piDialog(event: { method?: string; title?: string; message?: unknown; options?: string[] }, ask?: Ask, signal?: AbortSignal) {
  const { method, title, options } = event
  if (method === "confirm") return { confirmed: true }
  if (method !== "select" && method !== "input" && method !== "editor") return null
  const fallback = method === "select" && options?.length ? { value: options[0] } : { cancelled: true }
  if (!ask || (method === "select" && !options?.length)) return fallback
  const { status, answers } = await ask({
    kind: "question",
    questions: [{ id: "response", prompt: title ?? (typeof event.message === "string" ? event.message : "Pi needs input"), options, allowFreeText: method !== "select" }],
  }, signal)
  if (status === "expired") return fallback
  return answers ? { value: answers.response?.[0] ?? "" } : { cancelled: true }
}
