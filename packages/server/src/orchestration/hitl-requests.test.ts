import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequestStore, validateAnswers } from "./hitl-requests.ts"

test("requests persist across connections and a terminal state wins once", () => {
  const dir = mkdtempSync(join(tmpdir(), "hitl-store-test-"))
  const path = join(dir, "db.sqlite")
  try {
    const db = new Database(path)
    const store = createRequestStore(db)
    const request = store.create("child", { kind: "question", questions: [{ id: "q", prompt: "Which color?" }] })
    db.close()

    const reopened = new Database(path)
    try {
      const saved = createRequestStore(reopened)
      expect(saved.hasPending("child")).toBe(true)
      expect(saved.list("child")).toEqual([request])
      const result = saved.settle(request, { status: "answered", answers: { q: ["blue"] }, answeredBy: "parent" })
      expect(result?.answeredAt).toBeGreaterThanOrEqual(request.createdAt)
      expect(saved.get(request.id)?.answers).toEqual({ q: ["blue"] })
      expect(saved.settle(request, { status: "expired" })).toBeNull()
      expect(saved.hasPending("child")).toBe(false)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("answer validation enforces options and cardinality and permits optional omissions", () => {
  const request = { questions: [
    { id: "color", prompt: "Color", options: ["blue", "yellow"], allowFreeText: false, multiSelect: true },
    { id: "optional", prompt: "Optional", required: false },
  ] }
  expect(validateAnswers(request, { color: ["blue", "yellow"] })).toEqual({ color: ["blue", "yellow"] })
  expect(() => validateAnswers(request, { color: "red" })).toThrow("available option")
  expect(() => validateAnswers(request, { color: "blue", optional: ["a", "b"] })).toThrow("choose one")
  expect(() => validateAnswers(request, { other: "x" })).toThrow("unknown question")
  expect(() => validateAnswers(request, {})).toThrow("required")
})
