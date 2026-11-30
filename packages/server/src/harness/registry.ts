// Registers every external harness driver as a provider in the provider
// registry (runtime: "harness"), so harness sessions reuse the existing model
// picker, pinned selections, sidebar and REST surface unchanged.
import type { HarnessInfo } from "@chunky/protocol"
import { isProviderEnabled } from "../settings.ts"
import type { ProviderDef } from "../providers/registry.ts"
import type { HarnessDetection, HarnessDriver } from "./types.ts"
import { claudeCodeDriver } from "./drivers/claude-code.ts"
import { codexDriver } from "./drivers/codex.ts"
import { cursorDriver } from "./drivers/cursor.ts"
import { antigravityDriver } from "./drivers/antigravity.ts"
import { piDriver } from "./drivers/pi.ts"

import { fakeDriver } from "./drivers/fake.ts"

export const HARNESS_DRIVERS: HarnessDriver[] = [
  claudeCodeDriver, codexDriver, cursorDriver, antigravityDriver, piDriver,
  ...(process.env.CHUNKY_FAKE_HARNESS === "1" ? [fakeDriver] : []),
]

const DETECT_TTL_MS = 30_000
/** Completed detections only; an in-flight probe never masquerades as a result. */
const detections = new Map<string, { at: number; value: HarnessDetection }>()
const pending = new Map<string, Promise<HarnessDetection>>()

export function harnessDriverForProvider(providerId: string): HarnessDriver | undefined {
  return HARNESS_DRIVERS.find((d) => d.providerId === providerId)
}

export function harnessDriver(id: string): HarnessDriver | undefined {
  return HARNESS_DRIVERS.find((d) => d.id === id)
}

/** Cached detection; probes when missing/stale or forced. */
export async function detectHarness(driver: HarnessDriver, force = false): Promise<HarnessDetection> {
  const cached = detections.get(driver.id)
  if (cached && !force && Date.now() - cached.at < DETECT_TTL_MS) return cached.value
  const inflight = pending.get(driver.id)
  if (inflight) return inflight
  const probe = driver.detect()
    .catch((err): HarnessDetection => ({ installed: false, auth: "unknown", detail: (err as Error)?.message ?? String(err) }))
    .then((value) => { detections.set(driver.id, { at: Date.now(), value }); return value })
    .finally(() => pending.delete(driver.id))
  pending.set(driver.id, probe)
  return probe
}

/** Last completed detection without waiting (null before the first one);
 *  refreshes in the background once stale. */
export function cachedDetection(driver: HarnessDriver): HarnessDetection | null {
  const c = detections.get(driver.id)
  if (!c || Date.now() - c.at > DETECT_TTL_MS) void detectHarness(driver)
  return c?.value ?? null
}

export async function harnessInfo(driver: HarnessDriver, force = false): Promise<HarnessInfo> {
  const d = await detectHarness(driver, force)
  return {
    id: driver.id,
    providerId: driver.providerId,
    label: driver.label,
    installed: d.installed,
    ...(d.version ? { version: d.version } : {}),
    ...(d.binaryPath ? { binaryPath: d.binaryPath } : {}),
    auth: d.auth,
    ...(d.detail ? { detail: d.detail } : {}),
    installHint: driver.installHint,
    capabilities: driver.capabilities,
    enabled: isProviderEnabled(driver.providerId),
  }
}

export async function harnessInfos(force = false): Promise<HarnessInfo[]> {
  return Promise.all(HARNESS_DRIVERS.map((d) => harnessInfo(d, force)))
}

export function harnessProviderDef(driver: HarnessDriver): ProviderDef {
  return {
    id: driver.providerId,
    label: driver.label,
    billing: "subscription",
    runtime: "harness",
    harness: driver.id,
    ready: () => {
      const d = cachedDetection(driver)
      // Before the first async detection lands (e.g. resolving the active
      // provider at boot), fall back to "is the binary on PATH".
      if (!d) return Boolean(driver.binaryNames?.some((name) => Bun.which(name)))
      return Boolean(d.installed && d.auth !== "missing")
    },
    authInfo: () => {
      const d = cachedDetection(driver)
      if (!d) return { state: "unknown", canLogin: false }
      if (!d.installed) return { state: "missing", detail: `${driver.label} is not installed. ${driver.installHint}`, canLogin: false }
      if (d.auth === "missing") return { state: "missing", detail: d.detail ?? `Sign in to ${driver.label} in a terminal first.`, canLogin: false }
      return { state: "ok", ...(d.detail ? { detail: d.detail } : {}), canLogin: false }
    },
    ensureAuth: async () => {
      const d = await detectHarness(driver)
      if (!d.installed) throw new Error(`${driver.label} is not installed. ${driver.installHint}`)
      if (d.auth === "missing") throw new Error(d.detail ?? `${driver.label} is not signed in. Sign in from a terminal, then retry.`)
    },
    listModels: () => driver.listModels(),
  }
}

export function registerHarnessProviders(register: (def: ProviderDef) => void): void {
  for (const driver of HARNESS_DRIVERS) {
    register(harnessProviderDef(driver))
    void detectHarness(driver)
  }
}

export function shutdownHarnesses(): void {
  for (const d of HARNESS_DRIVERS) { try { d.shutdown?.() } catch {} }
}
