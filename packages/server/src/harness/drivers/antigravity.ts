import { access, readFile } from "node:fs/promises"
import { constants } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { findBinary } from "../jsonrpc.ts"
import { createAcpDriver } from "./acp.ts"

async function findAntigravity(): Promise<string | null> {
  const bin = await findBinary(["agy", "antigravity"])
  if (bin) return bin
  // T3 Code can manage a standalone ACP install outside PATH. Resolve only its active release.
  const home = process.env.T3CODE_HOME || join(homedir(), ".t3")
  const root = join(home, "tools", "antigravity-acp", `${process.platform}-${process.arch}`)
  try {
    const active: { releaseId?: string } = JSON.parse(await readFile(join(root, "active.json"), "utf8"))
    if (!active.releaseId || !/^[a-f0-9]{64}$/.test(active.releaseId)) return null
    const executable = join(root, "versions", active.releaseId, process.platform === "win32" ? "agy.exe" : "antigravity")
    await access(executable, constants.X_OK)
    return executable
  } catch {
    return null
  }
}

export const antigravityDriver = createAcpDriver({
  id: "antigravity",
  providerId: "antigravity",
  label: "Antigravity",
  installHint: "Install the Antigravity CLI (`agy`) and run `agy` to sign in.",
  binaryNames: ["agy", "antigravity"],
  findBinary: findAntigravity,
  args: ["acp"],
  env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  authMethodId: "oauth-personal",
  authenticateEagerly: true,
  resumeMethod: "resume",
  systemPromptExtension: "antigravity",
})
