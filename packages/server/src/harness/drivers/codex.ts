// PLACEHOLDER — replaced by the real driver implementation.
import type { HarnessDriver } from "../types.ts"

export const codexDriver: HarnessDriver = {
  id: "codex",
  providerId: "codex-cli",
  label: "Codex",
  installHint: "Install with `npm i -g @openai/codex` (or brew install codex), then `codex login`.",
  capabilities: { resume: false, images: false, orchestrationTools: false, interrupt: false, effort: false },
  async detect() { return { installed: false, auth: "unknown", detail: "driver not implemented yet" } },
  async listModels() { return [] },
  async runTurn() { throw new Error("Codex driver not implemented yet") },
}
