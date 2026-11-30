import { expect, test } from "bun:test"
import { nextScheduledRun } from "./next-scheduled-run.ts"
import type { TaskSchedule } from "@chunky/protocol"

const next = (schedule: TaskSchedule, from: string) => {
  const time = nextScheduledRun(schedule, Date.parse(from))
  return time === null ? null : new Date(time).toISOString()
}

test("interval and one-time schedules return the next timestamp", () => {
  expect(next({ type: "interval", everyMs: 60_000 }, "2026-06-01T12:00:00Z")).toBe("2026-06-01T12:01:00.000Z")
  expect(next({ type: "once", runAt: "2026-06-01T08:05:00-04:00" }, "2026-06-01T12:00:00Z")).toBe("2026-06-01T12:05:00.000Z")
  expect(next({ type: "once", runAt: "2026-06-01T12:00:00Z" }, "2026-06-01T12:00:00Z")).toBeNull()
  expect(next({ type: "webhook" }, "2026-06-01T12:00:00Z")).toBeNull()
})

test("fixed time uses the configured timezone and local weekday", () => {
  const weekdays = { type: "fixed_time", timeOfDay: "09:30", weekdays: [1, 5], tz: "America/New_York" } as const
  expect(next({ ...weekdays, weekdays: [...weekdays.weekdays] }, "2026-06-05T13:31:00Z")).toBe("2026-06-08T13:30:00.000Z")
  expect(next({ type: "fixed_time", timeOfDay: "08:00", weekdays: [1], tz: "Asia/Tokyo" }, "2026-06-07T22:00:00Z")).toBe("2026-06-07T23:00:00.000Z")
})

test("fixed time skips missing times and runs once when a local time repeats", () => {
  const eastern = { type: "fixed_time", tz: "America/New_York" } as const
  expect(next({ ...eastern, timeOfDay: "02:30" }, "2026-03-08T05:00:00Z")).toBe("2026-03-09T06:30:00.000Z")
  expect(next({ ...eastern, timeOfDay: "01:30" }, "2026-11-01T04:00:00Z")).toBe("2026-11-01T05:30:00.000Z")
  expect(next({ ...eastern, timeOfDay: "01:30" }, "2026-11-01T05:31:00Z")).toBe("2026-11-02T06:30:00.000Z")
})
