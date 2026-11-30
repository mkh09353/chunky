// PLACEHOLDER — replaced by the real driver implementation.
import type { HarnessDriver } from "../types.ts"

export const antigravityDriver: HarnessDriver = {
  id: "antigravity",
  providerId: "antigravity",
  label: "Antigravity",
  installHint: "Install Google Antigravity and sign in.",
  capabilities: { resume: false, images: false, orchestrationTools: false, interrupt: false, effort: false },
  async detect() { return { installed: false, auth: "unknown", detail: "driver not implemented yet" } },
  async listModels() { return [] },
  async runTurn() { throw new Error("Antigravity driver not implemented yet") },
}
