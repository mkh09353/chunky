// PLACEHOLDER — replaced by the real driver implementation.
import type { HarnessDriver } from "../types.ts"

export const piDriver: HarnessDriver = {
  id: "pi",
  providerId: "pi",
  label: "Pi",
  installHint: "Install with `npm i -g @mariozechner/pi-coding-agent`.",
  capabilities: { resume: false, images: false, orchestrationTools: false, interrupt: false, effort: false },
  async detect() { return { installed: false, auth: "unknown", detail: "driver not implemented yet" } },
  async listModels() { return [] },
  async runTurn() { throw new Error("Pi driver not implemented yet") },
}
