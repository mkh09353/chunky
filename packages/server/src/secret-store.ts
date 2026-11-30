import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { SecretField, SecretMetadata } from "@chunky/protocol"

const secretId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const fileLifetime = 15 * 60_000
const stateDir = () => dirname(resolve(process.env.CHUNKY_AUTH || "auth.json"))
const valueDirectory = () => join(stateDir(), "secrets")
const fileDirectory = () => join(valueDirectory(), "tmp")

interface SavedSecret extends SecretMetadata { value: string }

function read(id: string): SavedSecret | undefined {
  if (!secretId.test(id)) return
  try { return JSON.parse(readFileSync(join(valueDirectory(), id), "utf8")) as SavedSecret } catch { return }
}

function files(dir: string): string[] {
  try { return readdirSync(dir).filter((id) => secretId.test(id)) } catch { return [] }
}

export function listSecrets(): SecretMetadata[] {
  return files(valueDirectory()).flatMap((id) => {
    const row = read(id)
    return row ? [{ id, name: row.name, label: row.label, createdAt: row.createdAt }] : []
  }).sort((a, b) => b.createdAt - a.createdAt)
}

export function deleteSecret(id: string): boolean {
  if (!secretId.test(id)) return false
  try { rmSync(join(valueDirectory(), id)); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function expireFile(path: string, expiresAt: number): void {
  const remove = () => { try { rmSync(path, { force: true }) } catch { /* retry on server startup */ } }
  if (expiresAt <= Date.now()) remove()
  else setTimeout(remove, expiresAt - Date.now()).unref()
}

export function rearmSecretFileExpiry(): void {
  const dir = fileDirectory()
  for (const id of files(dir)) {
    const path = join(dir, id)
    try { expireFile(path, statSync(path).mtimeMs + fileLifetime) } catch { /* already removed */ }
  }
}

export function saveSecretFields(
  label: string,
  fields: SecretField[],
  values: Record<string, string>,
  delivery: "ref" | "file",
): Record<string, string> {
  const dir = delivery === "file" ? fileDirectory() : valueDirectory()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const createdAt = Date.now()
  const written: string[] = []
  try {
    return Object.fromEntries(fields.map((field) => {
      const id = randomUUID()
      const path = join(dir, id)
      const value = values[field.name]!
      const row: SavedSecret = { id, name: field.name, label: fields.length === 1 ? label : `${label} · ${field.label}`, createdAt, value }
      written.push(path)
      writeFileSync(path, delivery === "file" ? value : JSON.stringify(row), { mode: 0o600, flag: "wx" })
      if (delivery === "file") expireFile(path, createdAt + fileLifetime)
      return [field.name, delivery === "file" ? path : `secret://${id}`]
    }))
  } catch {
    for (const path of written) {
      try { rmSync(path, { force: true }) } catch { /* best effort on storage failure */ }
    }
    throw new Error("Could not store the requested secret.")
  }
}

/** Resolve only settings values, immediately before handing off an MCP configuration. */
export function resolveSecretValue(value: string): string {
  return value.replace(/secret:\/\/([0-9a-f-]{36}(?![0-9a-f-])|[^\s"']+)/g, (_, id: string) => {
    const secret = read(id)
    if (!secret) throw new Error("An MCP secret reference is missing.")
    return secret.value
  })
}
