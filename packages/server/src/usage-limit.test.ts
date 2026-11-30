import { describe, expect, test } from "bun:test"
import { parseUsageResetAt, usageLimitMessage } from "./usage-limit.ts"

const now = Date.parse("2026-11-30T15:00:00Z")

describe("provider usage reset time", () => {
  test.each([
    ["Claude Code: Usage limit reached · resets 3pm (America/New_York)", Date.parse("2026-11-30T20:00:00Z")],
    ["Claude Code: You've hit your limit · resets Dec 1, 3pm (America/New_York)", Date.parse("2026-12-01T20:00:00Z")],
    ["Codex: You’ve hit your usage limit. Try again at Dec 1st, 2026 12:05 AM.", new Date(2026, 11, 1, 0, 5).getTime()],
    ["Cursor: HTTP 429 Too Many Requests. Retry-After: 120", now + 120_000],
    ["Antigravity: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4m42s.", now + 282_000],
    ["Pi: 429 rate_limit_error. Try again in 15 seconds.", now + 15_000],
    ["APIError: 429. Resets at 2026-11-30T15:05:01Z", now + 301_000],
  ])("%s", (message, resetAt) => {
    expect(usageLimitMessage(message)).toBe(message)
    expect(parseUsageResetAt(message, now)).toBe(resetAt)
  })

  test("uses the local date and time zone for a clock-only Codex reset", () => {
    const localNow = new Date(2026, 10, 30, 14, 0).getTime()
    expect(parseUsageResetAt("Codex: You've hit your usage limit. Try again at 3:37 PM.", localNow))
      .toBe(new Date(2026, 10, 30, 15, 37).getTime())
  })

  test("honors Retry-After from a wrapped provider exception", () => {
    const error = { message: "call failed", lastError: { statusCode: 429, responseHeaders: { "retry-after": "45" } } }
    expect(parseUsageResetAt(usageLimitMessage(error)!, now)).toBe(now + 45_000)
  })

  test("ignores missing or expired resets and unrelated failures", () => {
    expect(parseUsageResetAt("Rate limit exceeded. Try again later.", now)).toBeUndefined()
    expect(parseUsageResetAt("Rate limited. Retry-After: Mon, 30 Nov 2026 14:00:00 GMT", now)).toBeUndefined()
    expect(usageLimitMessage("ECONNRESET while streaming")).toBeUndefined()
    expect(usageLimitMessage("You exceeded the context window token limit")).toBeUndefined()
  })
})
