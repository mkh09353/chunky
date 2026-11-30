import type { TaskSchedule } from "@chunky/protocol"

const dayMs = 86_400_000

/** The first occurrence strictly after from. Weekdays use Sunday=0 in the
 * schedule's local timezone. A missing DST time is skipped and a repeated
 * local time runs only at its first occurrence. */
export function nextScheduledRun(schedule: TaskSchedule, from: number): number | null {
  switch (schedule.type) {
    case "webhook": return null
    case "once": {
      const time = Date.parse(schedule.runAt)
      return time > from ? time : null
    }
    case "interval": {
      const time = from + schedule.everyMs
      return time <= 8.64e15 ? time : null
    }
    case "fixed_time": {
      const formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone: schedule.tz,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      })
      // Represent wall-clock minutes as UTC timestamps only for calendar math.
      const wallTime = (time: number) => {
        const parts = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]))
        return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`)
      }
      const today = Math.floor(wallTime(from) / dayMs) * dayMs
      const [hour, minute] = schedule.timeOfDay.split(":").map(Number)
      // Examine both sides of a transition, then round-trip each candidate.
      // Two weeks cover a weekly occurrence skipped by a timezone transition.
      for (let day = today; day <= today + 14 * dayMs; day += dayMs) {
        if (schedule.weekdays && !schedule.weekdays.includes(new Date(day).getUTCDay())) continue
        const wall = day + ((hour ?? 0) * 60 + (minute ?? 0)) * 60_000
        const offsets = new Set([wall - dayMs, wall, wall + dayMs].map((utc) => wallTime(utc) - utc))
        const match = Math.min(...[...offsets].map((offset) => wall - offset).filter((utc) => wallTime(utc) === wall))
        if (Number.isFinite(match) && match > from) return match
      }
      return null
    }
  }
}
