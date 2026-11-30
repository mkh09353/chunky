import { createHmac, timingSafeEqual } from "node:crypto"
import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ArtifactHtmlEvent, ArtifactVideoEvent, PreviewsEvent } from "@chunky/protocol"
import { stateDir } from "../../repos.ts"
import { getServerToken } from "../../settings.ts"
import { emitToSession } from "../../session-bus.ts"

export const MAX_HTML_BYTES = 5 * 1024 * 1024
export const ARTIFACT_ROUTE = "/api/artifacts"
const viewPrefix = ARTIFACT_ROUTE + "/view/"
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
export const ARTIFACT_ID = new RegExp(`^${uuid}$`)
const viewPattern = new RegExp(`^${viewPrefix}(${uuid})/([1-9][0-9]{0,8})/([a-f0-9]{64})/(.+)$`)
const apiPattern = new RegExp(`^${ARTIFACT_ROUTE}/(${uuid})(?:\\.html|/(access|source))?$`)
const cdns = "https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com"
const resizeScript = `<script>(() => {
  if (parent === window) return;
  let previous = -1;
  const report = () => {
    const body = document.body;
    if (!body) return;
    const size = Math.ceil(body.getBoundingClientRect().bottom + scrollY + (parseFloat(getComputedStyle(body).marginBottom) || 0));
    if (size !== previous) {
      previous = size;
      parent.postMessage({type:"chunky.artifact.resize",height:size}, "*");
    }
  };
  addEventListener("DOMContentLoaded", () => {
    new ResizeObserver(report).observe(document.body);
    report();
  }, {once:true});
  addEventListener("load", report, {once:true});
})();</script>`

type HtmlRecord = { event: ArtifactHtmlEvent; directory?: string }
type Record = HtmlRecord | { event: ArtifactVideoEvent }
const root = () => join(stateDir(), "artifacts")
const versionStem = (id: string, version: number) => join(root(), version === 1 ? id : `${id}.${version}`)
const versionRecord = (id: string, version: number) => versionStem(id, version) + ".json"

export function jailedFile(rootPath: string, input: string): string {
  const root = realpathSync(rootPath)
  const fromOriginal = isAbsolute(input) ? relative(resolve(rootPath), input) : input
  const candidate = isAbsolute(input) && (isAbsolute(fromOriginal) || fromOriginal === ".." || fromOriginal.startsWith(".." + sep))
    ? resolve(input)
    : resolve(root, fromOriginal)
  const assertInside = (path: string) => {
    const rest = relative(root, path)
    if (!rest || isAbsolute(rest) || rest.split(sep).some((part) => !part || part.startsWith("."))) {
      throw new Error("Preview files must be inside the workspace or preview directory")
    }
  }
  assertInside(candidate)
  const path = realpathSync(candidate)
  assertInside(path)
  return path
}

export function readBoundedFile(path: string, maxBytes: number): Buffer {
  // Nonblocking open also prevents a named pipe in a workspace from hanging the server.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const file = fstatSync(fd)
    if (!file.isFile()) throw new Error("Preview path must be a regular file")
    if (file.size > maxBytes) throw new Error(`Preview file exceeds ${maxBytes} bytes`)
    const data = Buffer.alloc(file.size + 1)
    let offset = 0
    while (offset < data.length) {
      const count = readSync(fd, data, offset, data.length - offset, offset)
      if (!count) break
      offset += count
    }
    if (offset > file.size) throw new Error("Preview file changed while it was being read")
    return data.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}


function loadRecord(id: string, version?: number): Record | null {
  try {
    const path = version == null ? join(root(), id + ".latest") : versionRecord(id, version)
    return JSON.parse(readFileSync(path, "utf8")) as Record
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  const temp = path + "." + crypto.randomUUID() + ".tmp"
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function publish(record: Record) {
  const { event } = record
  const json = JSON.stringify(record)
  writeAtomic(versionRecord(event.artifactId, event.version), json)
  writeAtomic(join(root(), event.artifactId + ".latest"), json)
  emitToSession(event.sessionId, event)
}

export function saveHtml(
  sessionId: string,
  workspace: string | null,
  input: { html?: string; path?: string; artifact_id?: string; title?: string; height?: number; kind?: ArtifactHtmlEvent["kind"] },
  withAssets: boolean,
): ArtifactHtmlEvent {
  if ((input.html == null) === (input.path == null)) throw new Error("Provide exactly one of html or path")
  if (input.artifact_id && !ARTIFACT_ID.test(input.artifact_id)) throw new Error("Invalid artifact_id")
  const existing = input.artifact_id ? loadRecord(input.artifact_id) : null
  if (input.artifact_id && (existing?.event.type !== "artifact.html" || existing.event.sessionId !== sessionId)) {
    throw new Error("HTML artifact not found in this session")
  }
  if (input.path != null && !workspace) throw new Error("This session has no workspace for preview files")
  const source = input.path != null ? jailedFile(workspace!, input.path) : undefined
  const html = source ? readBoundedFile(source, MAX_HTML_BYTES).toString("utf8") : input.html!
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error("HTML preview exceeds 5 MiB")
  const previous = existing?.event.type === "artifact.html" ? existing.event : undefined
  const event: ArtifactHtmlEvent = {
    type: "artifact.html",
    sessionId,
    artifactId: previous?.artifactId ?? crypto.randomUUID(),
    title: input.title ?? previous?.title ?? "HTML preview",
    height: input.height ?? previous?.height,
    kind: input.kind ?? previous?.kind,
    version: (previous?.version ?? 0) + 1,
  }
  mkdirSync(root(), { recursive: true, mode: 0o700 })
  writeAtomic(versionStem(event.artifactId, event.version) + ".html", html)
  publish({ event, directory: withAssets && source ? dirname(source) : undefined })
  return event
}

export function recordingPath(id: string, name: string): string {
  return join(root(), id + "-recording", name)
}

export function publishRecording(event: ArtifactVideoEvent): void {
  publish({ event })
}

function grant(id: string, version: number): string {
  return createHmac("sha256", getServerToken()).update(`artifact:view:${id}:${version}`).digest("hex")
}

function viewPath(event: PreviewsEvent): string {
  return `${viewPrefix}${event.artifactId}/${event.version}/${grant(event.artifactId, event.version)}/`
}

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"], [".js", "text/javascript; charset=utf-8"], [".mjs", "text/javascript; charset=utf-8"],
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"],
  [".svg", "image/svg+xml"], [".avif", "image/avif"], [".ico", "image/x-icon"],
  [".woff", "font/woff"], [".woff2", "font/woff2"], [".ttf", "font/ttf"],
  [".mp4", "video/mp4"], [".webm", "video/webm"], [".mp3", "audio/mpeg"],
])

function artifactHeaders(type: string, assetScope = ""): Headers {
  const sources = [cdns, assetScope].filter(Boolean).join(" ")
  return new Headers({
    "Content-Type": type,
    "Content-Security-Policy": [
      "sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'",
      `script-src 'unsafe-inline' ${sources}`, `style-src 'unsafe-inline' ${sources}`,
      `img-src data: blob: ${sources}`, `font-src data: ${sources}`,
      `media-src data: blob: ${assetScope || "'none'"}`, "connect-src 'none'",
    ].join("; "),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
    "Access-Control-Allow-Origin": "*",
  })
}

function documentWithResize(html: string): string {
  // Append before the final closing body when present. This preserves the
  // author's doctype and lets the observer see the fully parsed body.
  const end = html.toLowerCase().lastIndexOf("</body")
  return end === -1 ? html + resizeScript : html.slice(0, end) + resizeScript + html.slice(end)
}

function encodedAssetName(name: string): string | null {
  try {
    const decoded = name.split("/").map(decodeURIComponent)
    if (decoded.some((part) => !part || part.startsWith(".") || /[/\\\0]/.test(part))) return null
    return decoded.join(sep)
  } catch {
    return null
  }
}

// Mounted before general API auth. The capability is bound to one artifact
// version and enables only GET/HEAD for that artifact, never a Chunky API call.
export async function serveArtifactView(req: Request, url: URL): Promise<Response | null> {
  const match = viewPattern.exec(url.pathname)
  if (!match) return url.pathname.startsWith(viewPrefix) ? new Response(null, { status: 404 }) : null
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } })
  const id = match[1]!
  const version = Number(match[2])
  const name = match[4]!
  if (!timingSafeEqual(Buffer.from(match[3]!), Buffer.from(grant(id, version)))) return new Response(null, { status: 404 })
  const record = loadRecord(id, version)
  if (!record) return new Response(null, { status: 404 })

  const event = record.event
  try {
    if (event.type === "artifact.html") {
      const directory = "directory" in record ? record.directory : undefined
      if (name === "preview.html") {
        const path = versionStem(id, event.version) + ".html"
        const scopes = directory
          ? ["http://*:*", "https://*:*"].flatMap((origin) => [origin + viewPath(event), origin + "/chunky-api" + viewPath(event)]).join(" ")
          : ""
        return new Response(req.method === "HEAD" ? null : documentWithResize(readFileSync(path, "utf8")), {
          headers: artifactHeaders("text/html; charset=utf-8", scopes),
        })
      }
      const asset = encodedAssetName(name)
      const type = asset && contentTypes.get(extname(asset).toLowerCase())
      if (directory && asset && type) {
        // Check both lexical and canonical paths. Refuse a replaced root
        // directory too, so a preview cannot be retargeted by a symlink.
        if (realpathSync(directory) !== directory) return new Response(null, { status: 404 })
        const data = readBoundedFile(jailedFile(directory, asset), MAX_HTML_BYTES)
        return new Response(req.method === "HEAD" ? null : Uint8Array.from(data), { headers: artifactHeaders(type) })
      }
    } else if (event.format === "mp4" ? name === "recording.mp4" : /^frame-\d{4}\.png$/.test(name)) {
      const file = Bun.file(recordingPath(id, name))
      if (await file.exists()) {
        const headers = artifactHeaders(event.format === "mp4" ? "video/mp4" : "image/png")
        if (event.format === "mp4") {
          headers.set("Accept-Ranges", "bytes")
          const range = req.headers.get("Range")
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range)
            const start = match?.[1] ? Number(match[1]) : Math.max(0, file.size - Number(match?.[2]))
            const end = match?.[1] && match[2] ? Math.min(file.size - 1, Number(match[2])) : file.size - 1
            if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end) {
              headers.set("Content-Range", `bytes */${file.size}`)
              return new Response(null, { status: 416, headers })
            }
            headers.set("Content-Range", `bytes ${start}-${end}/${file.size}`)
            headers.set("Content-Length", String(end - start + 1))
            return new Response(req.method === "HEAD" ? null : file.slice(start, end + 1), { status: 206, headers })
          }
        }
        headers.set("Content-Length", String(file.size))
        return new Response(req.method === "HEAD" ? null : file, { headers })
      }
    }
  } catch {
    // Paths can disappear or change after the preview was created.
  }
  return new Response(null, { status: 404 })
}

export async function artifactRoute(req: Request, url: URL, json: (body: unknown, status?: number) => Response): Promise<Response | null> {
  const match = apiPattern.exec(url.pathname)
  if (!match || req.method !== "GET") return null
  const [, id, mode] = match
  const rawVersion = url.searchParams.get("v")
  if (rawVersion && !/^[1-9][0-9]{0,8}$/.test(rawVersion)) return json({ error: "Invalid artifact version" }, 400)
  const record = loadRecord(id!, rawVersion ? Number(rawVersion) : undefined)
  if (!record) return json({ error: "Artifact not found" }, 404)
  const event = record.event
  const scope = viewPath(event)
  if (mode === "access") return json({ path: scope + (event.type === "artifact.html" ? "preview.html" : event.format === "mp4" ? "recording.mp4" : "") })
  if (event.type !== "artifact.html") return json({ error: "HTML artifact not found" }, 404)
  if (mode === "source") {
    const response = json({ html: readFileSync(versionStem(event.artifactId, event.version) + ".html", "utf8") })
    response.headers.set("Cache-Control", "no-store")
    return response
  }
  // Render through the same scoped URL used by the app. Relative asset
  // requests inherit that scope without receiving the server bearer token.
  return new Response(null, {
    status: 302,
    headers: { Location: scope + "preview.html", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
  })
}
