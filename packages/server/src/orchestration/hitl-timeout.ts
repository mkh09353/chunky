export function requestTimeoutMs(): number {
  const ms = Number(process.env.CHUNKY_REQUEST_TIMEOUT_MS)
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 2_147_483_647) : 30 * 60_000
}
