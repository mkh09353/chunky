import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { jailedFile, MAX_HTML_BYTES, readBoundedFile, saveHtml } from "./features/preview-artifacts.ts"

test("inline storage checks the UTF-8 byte cap and requires exactly one input", () => {
  expect(() => saveHtml("preview-test", null, { html: "é".repeat(MAX_HTML_BYTES / 2 + 1) }, false)).toThrow("5 MiB")
  expect(() => saveHtml("preview-test", null, { html: "text", path: "index.html" }, false)).toThrow("exactly one")
})

test("workspace preview reads refuse outside paths, symlinks and over-limit files", () => {
  const dir = mkdtempSync(join(tmpdir(), "chunky-preview-unit-"))
  try {
    const workspace = join(dir, "workspace")
    mkdirSync(workspace)
    const file = join(workspace, "index.html")
    writeFileSync(file, "hello")
    writeFileSync(join(dir, "outside.html"), "outside")
    symlinkSync(join(dir, "outside.html"), join(workspace, "outside.html"))
    const inside = jailedFile(workspace, file)
    expect(readBoundedFile(inside, 5).toString()).toBe("hello")
    expect(() => readBoundedFile(inside, 4)).toThrow("exceeds")
    expect(() => jailedFile(workspace, "../outside.html")).toThrow("inside")
    expect(() => jailedFile(workspace, "outside.html")).toThrow("inside")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
