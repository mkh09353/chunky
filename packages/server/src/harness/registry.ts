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
const detections = new Map<string, { at: number; value: HarnessDetection; pending?: Promise<HarnessDetection> }>()

export function harnessDriverForProvider(providerId: string): HarnessDriver | undefined {
  return HARNESS_DRIVERS.find((d) => d.providerId === providerId)
}

export function harnessDriver(id: string): HarnessDriver | undefined {
  return HARNESS_DRIVERS.find((d) => d.id === id)
}

/** Cached detection; refreshes in the background once stale. */
export async function detectHarness(driver: HarnessDriver, force = false): Promise<HarnessDetection> {
  const cached = detections.get(driver.id)
  const fresh = cached && Date.now() - cached.at < DETECT_TTL_MS
  if (cached && fresh && !force) return cached.value
  if (cached?.pending) return cached.pending
  const pending = driver.detect().catch((err): HarnessDetection => ({ installed: false, auth: "unknown", detail: (err as Error)?.message ?? String(err) }))
  detections.set(driver.id, { at: cached?.at ?? 0, value: cached?.value ?? { installed: false, auth: "unknown" }, pending })
  const value = await pending
  detections.set(driver.id, { at: Date.now(), value })
  return value
}

/** Last known detection without probing (for synchronous `ready()`). */
export function cachedDetection(driver: HarnessDriver): HarnessDetection | null {
  const c = detections.get(driver.id)
  if (!c) { void detectHarness(driver); return null }
  if (Date.now() - c.at > DETECT_TTL_MS && !c.pending) void detectHarness(driver)
  return c.value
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
      return Boolean(d?.installed && d.auth !== "missing")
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
