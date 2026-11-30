import { expect, test } from "bun:test"
import { claudeUserInput, codexElicitation, codexUserInput, piDialog } from "./hitl-translation.ts"

test("Codex input uses the native question ID and answer array envelope", async () => {
  const result = await codexUserInput([{ id: "scope", question: "Scope?", isOther: true, options: [{ label: "One" }] }], async (request) => {
    expect(request.questions[0]).toMatchObject({ id: "scope", prompt: "Scope?", options: ["One"], allowFreeText: true })
    return { status: "answered", answers: { scope: ["Two"] } }
  })
  expect(result).toEqual({ answers: { scope: { answers: ["Two"] } } })
})

test("Codex elicitation returns typed content and enum values", async () => {
  const result = await codexElicitation({
    mode: "form", message: "Configure",
    requestedSchema: { required: ["count"], properties: {
      count: { type: "integer", minimum: 2 },
      active: { type: "boolean" },
      scope: { type: "array", items: { anyOf: [{ const: "repo", title: "Repository" }] } },
    } },
  }, async (request, _signal, validate) => {
    expect(request.questions.find((q) => q.id === "scope")).toMatchObject({ options: ["Repository"], multiSelect: true, required: false })
    expect(() => validate?.({ count: ["1"] })).toThrow("valid integer")
    return { status: "answered", answers: { count: ["3"], active: ["No"], scope: ["Repository"] } }
  })
  expect(result).toEqual({ action: "accept", content: { count: 3, active: false, scope: ["repo"] }, _meta: null })
})

test("Claude answers are keyed by the original question and join multi-select choices", async () => {
  const input = { questions: [{ question: "What should run?", multiSelect: true, options: [{ label: "Unit" }, { label: "E2E" }] }] }
  const result = await claudeUserInput(input, async ({ questions }) => {
    expect(questions[0]?.multiSelect).toBe(true)
    return { status: "answered", answers: { "1": ["Unit", "E2E"] } }
  })
  expect(result).toEqual({ ...input, answers: { "What should run?": "Unit, E2E" } })
})

test("Pi timeout keeps its existing fallback while cancellation and answers translate", async () => {
  const select = { method: "select", options: ["A", "B"] }
  expect(await piDialog(select, async () => ({ status: "expired" }))).toEqual({ value: "A" })
  expect(await piDialog(select, async () => ({ status: "cancelled" }))).toEqual({ cancelled: true })
  expect(await piDialog(select, async () => ({ status: "answered", answers: { response: ["B"] } }))).toEqual({ value: "B" })
})
