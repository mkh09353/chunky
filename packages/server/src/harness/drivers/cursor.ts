// PLACEHOLDER — replaced by the real driver implementation.
import type { HarnessDriver } from "../types.ts"

export const cursorDriver: HarnessDriver = {
  id: "cursor",
  providerId: "cursor",
  label: "Cursor Agent",
  installHint: "Install with `curl https://cursor.com/install -fsS | bash`, then `cursor-agent login`.",
  capabilities: { resume: false, images: false, orchestrationTools: false, interrupt: false, effort: false },
  async detect() { return { installed: false, auth: "unknown", detail: "driver not implemented yet" } },
  async listModels() { return [] },
  async runTurn() { throw new Error("Cursor Agent driver not implemented yet") },
}
