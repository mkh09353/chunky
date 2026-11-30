const limitPattern = /\b(?:429|too many requests|resource exhausted|insufficient quota|hit your limit|(?:usage|rate|quota|request|capacity)[ -]+(?:limit(?:s|ed|ing)?|cap|exhausted|exceeded)|(?:hit|reached|exceeded|exhausted|out of|over).{0,36}\b(?:usage limit|quota|credits)|quota.{0,25}(?:exceeded|exhausted|reached))\b/i

export function usageLimitMessage(error: unknown): string | undefined {
  const seen = new Set<unknown>()
  function visit(value: unknown): string | undefined {
    if (typeof value === "string") return limitPattern.test(value.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2")) ? value : undefined
    if (!value || typeof value !== "object" || seen.has(value)) return
    seen.add(value)
    const { message, status, statusCode, code, cause, lastError, data, responseHeaders, headers } = value as Record<string, unknown>
    const detail = visit(data) ?? visit(lastError) ?? visit(cause) ?? visit(message)
    if (!detail && status !== 429 && statusCode !== 429 && code !== 429 && !visit(code)) return
    const h = responseHeaders ?? headers
    const retryAfter = h instanceof Headers ? h.get("retry-after") : (h as Record<string, unknown> | undefined)?.["retry-after"]
    const text = detail ?? (typeof message === "string" ? message : "HTTP 429")
    return typeof retryAfter === "string" ? `${text}\nRetry-After: ${retryAfter}` : text
  }
  return visit(error)
}

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

function zoneParts(time: number, zone?: string): number[] {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(zone ? { timeZone: zone } : {}), year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  }).formatToParts(time)
  return ["year", "month", "day", "hour", "minute", "second"].map((t) => Number(parts.find((p) => p.type === t)?.value))
}

function fromWallClock(parts: number[], zone?: string): number {
  const utc = ([year, month, day, hour, minute, second]: number[]) =>
    Date.UTC(year!, month! - 1, day, hour, minute, second)
  const wall = utc(parts)
  const estimate = wall + (wall - utc(zoneParts(wall, zone)))
  return estimate + (wall - utc(zoneParts(estimate, zone)))
}

/** Parse reset details from provider error text. Clock-only resets use the provider's local zone. */
export function parseUsageResetAt(message: string, now = Date.now()): number | undefined {
  const future = (time: number) => Number.isFinite(time) && time > now ? time : undefined
  const relative = /(?:retry[- ]after|try again in|resets? in|reset after)\s*[:=]?\s*((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|s|minutes?|m|hours?|h|days?|d)[ ,]*)+)/i.exec(message)
  if (relative) {
    let delay = 0
    for (const [, number, rawUnit] of relative[1]!.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|s|minutes?|m|hours?|h|days?|d)/gi)) {
      const unit = rawUnit!.toLowerCase()
      const key = unit === "ms" || unit.startsWith("mill") ? "ms" : unit[0]!
      delay += Number(number) * units[key]!
    }
    return future(now + delay)
  }
  const retryAfter = /\bretry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)(?=[\s,;.]|$)/i.exec(message)
  if (retryAfter) return future(now + Number(retryAfter[1]) * 1000)

  const reset = /\b(?:try again(?:\s+at|\s+on)?|(?:will )?resets?(?:\s+at|\s+on)?|retry[- ]after\s*:)\s+(.+)/i.exec(message)?.[1]
  if (!reset) return
  const absolute = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)/i.exec(reset)?.[1]
    ?? /^([A-Za-z]{3}, \d{1,2} [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT)/i.exec(reset)?.[1]
  if (absolute) return future(Date.parse(absolute))

  const clock = /^(?:(tomorrow)\s+(?:at\s+)?|([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?[,]?\s+(?:at\s+)?)?(\d{1,2})(?::(\d\d))?\s*(am|pm)(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)+|UTC|GMT)\))?/i.exec(reset)
  if (!clock) return
  const [, tomorrow, month, day, year, hour, minute, meridiem, zone] = clock
  const h = Number(hour), m = Number(minute ?? 0)
  if (h < 1 || h > 12 || m > 59) return
  const monthIndex = month ? months.indexOf(month.slice(0, 3).toLowerCase()) + 1 : 0
  if (month && !monthIndex) return
  try {
    const [currentYear, currentMonth, today] = zoneParts(now, zone)
    return future(fromWallClock([
      year ? Number(year) : currentYear!, monthIndex || currentMonth!,
      day ? Number(day) : today! + (tomorrow ? 1 : 0),
      h % 12 + (meridiem!.toLowerCase() === "pm" ? 12 : 0), m, 0,
    ], zone))
  } catch { return }
}
