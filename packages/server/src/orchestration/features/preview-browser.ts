import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ArtifactVideoEvent } from "@chunky/protocol"
import { getAppBrowserEndpoint } from "../../app-browser.ts"
import { CdpClient, interestingOutline, type CdpNode } from "../../cdp.ts"
import { isIncognitoSession } from "../../incognito.ts"
import { publishRecording, recordingPath } from "./preview-artifacts.ts"

type Dialog = { type: string; message: string; defaultPrompt?: string }
type ConsoleEntry = { level: string; text: string; timestamp: number }
type Pane = {
  key: string
  cdp: CdpClient
  dialog?: Dialog
  console: ConsoleEntry[]
  observing?: Promise<void>
  requests: Set<string>
  lastNetworkChange: number
}

let currentPane: Pane | undefined

export function browserPane(): Pane {
  const endpoint = getAppBrowserEndpoint()
  if (!endpoint) throw new Error("The Chunky desktop app isn't running. Open the app and its browser pane.")
  if (!endpoint.debuggable) throw new Error("Open the browser pane in a CDP-capable Chunky desktop build (CEF).")
  const key = `${endpoint.cdpUrl}/${endpoint.targetId ?? ""}`
  if (currentPane?.key === key) return currentPane
  currentPane?.cdp.close()
  const cdp = new CdpClient(endpoint.cdpUrl, endpoint.targetId)
  const pane: Pane = { key, cdp, console: [], requests: new Set(), lastNetworkChange: Date.now() }
  cdp.on<Dialog>("Page.javascriptDialogOpening", (dialog) => { pane.dialog = dialog })
  cdp.on("Page.javascriptDialogClosed", () => { pane.dialog = undefined })
  cdp.on("Page.frameNavigated", ({ frame }) => { if (!frame?.parentId) cdp.setRefs(new Map()) })
  cdp.on("Runtime.consoleAPICalled", ({ type, args, timestamp }) => {
    const text = (args ?? []).map((arg: { value?: unknown; description?: string }) => {
      return arg.description ?? (typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value)) ?? ""
    }).join(" ")
    addConsole(pane, type, text, timestamp)
  })
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails, timestamp }) => {
    addConsole(pane, "error", exceptionDetails?.exception?.description ?? exceptionDetails?.text ?? "JavaScript exception", timestamp)
  })
  cdp.on("Network.requestWillBeSent", ({ requestId, type }) => {
    if (type === "EventSource" || type === "WebSocket") return
    pane.requests.add(requestId)
    pane.lastNetworkChange = Date.now()
  })
  const finished = ({ requestId }: { requestId: string }) => {
    if (pane.requests.delete(requestId)) pane.lastNetworkChange = Date.now()
  }
  cdp.on("Network.loadingFinished", finished)
  cdp.on("Network.loadingFailed", finished)
  cdp.on("connection.closed", () => {
    pane.dialog = undefined
    pane.requests.clear()
    pane.observing = undefined
  })
  currentPane = pane
  return pane
}

function addConsole(pane: Pane, level: string, text: string, timestamp: number) {
  pane.console.push({ level, text: text.slice(0, 1500), timestamp })
  if (pane.console.length > 100) pane.console.shift()
}

async function observe(pane: Pane): Promise<void> {
  pane.observing ??= Promise.all([
    pane.cdp.command("Runtime.enable"),
    pane.cdp.command("Network.enable"),
  ]).then(() => undefined).catch((error) => {
    pane.observing = undefined
    throw error
  })
  await pane.observing
}

type Evaluation = { result?: { value?: unknown; description?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }

async function evaluate(cdp: CdpClient, expression: string, timeout = 10000): Promise<unknown> {
  const response = await cdp.command<Evaluation>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeout)
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
  return response.result?.value ?? response.result?.description ?? null
}

function describeDialog(dialog: Dialog): string {
  return `JavaScript ${dialog.type} dialog: ${dialog.message}\nUse browser_dialog to accept or dismiss it.`
}

async function whilePageInteractive(pane: Pane, action: () => Promise<string>): Promise<string> {
  await pane.cdp.connect()
  if (pane.dialog) return describeDialog(pane.dialog)
  let dispose = () => {}
  const dialog = new Promise<string>((resolve) => {
    dispose = pane.cdp.on<Dialog>("Page.javascriptDialogOpening", (event) => resolve(describeDialog(event)))
  })
  try {
    return await Promise.race([action(), dialog])
  } finally {
    dispose()
  }
}

export async function browserSnapshot(pane = browserPane()): Promise<string> {
  await pane.cdp.connect()
  if (pane.dialog) return describeDialog(pane.dialog)
  const { nodes } = await pane.cdp.command<{ nodes: CdpNode[] }>("Accessibility.getFullAXTree", undefined, 3500)
  const { text, refs } = interestingOutline(nodes ?? [])
  pane.cdp.setRefs(refs)
  const page = await evaluate(pane.cdp, "({url:location.href,title:document.title})", 2000) as { url: string; title: string }
  return `URL: ${page.url}\nTitle: ${page.title}\n${text.slice(0, 18000)}${text.length > 18000 ? "\n[truncated]" : ""}`
}

export async function browserNavigate(url: string): Promise<string> {
  const pane = browserPane()
  return whilePageInteractive(pane, async () => {
    await observe(pane)
    let loaded = false
    const dispose = pane.cdp.on("Page.loadEventFired", () => { loaded = true })
    try {
      const { errorText, loaderId } = await pane.cdp.command<{ errorText?: string; loaderId?: string }>("Page.navigate", { url })
      if (errorText) throw new Error(errorText)
      const deadline = Date.now() + 5000
      while (loaderId && !loaded && !pane.dialog && Date.now() < deadline) await Bun.sleep(75)
      return await browserSnapshot(pane)
    } finally {
      dispose()
    }
  })
}

async function box(cdp: CdpClient, ref: string) {
  const id = cdp.ref(ref)
  if (!id) throw new Error(`Unknown or stale ref ${ref}; call browser_snapshot again.`)
  const { model } = await cdp.command<{ model?: { content?: number[]; border?: number[] } }>("DOM.getBoxModel", { backendNodeId: id })
  const quad = model?.content ?? model?.border
  if (!quad || quad.length < 8) throw new Error(`Element ${ref} is not visible.`)
  return { id, x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 }
}

export async function browserClick(ref: string) {
  const pane = browserPane()
  return whilePageInteractive(pane, async () => {
    const { cdp } = pane
    const { x, y } = await box(cdp, ref)
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.command("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
    }
    return `Clicked ${ref}. Call browser_snapshot to see the result.`
  })
}

const keyCodes: Record<string, number> = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Delete: 46, Home: 36, End: 35 }
async function press(cdp: CdpClient, key: string) {
  const code = keyCodes[key]
  if (!code || typeof code !== "number") throw new Error(`Unsupported key ${key}`)
  for (const type of ["keyDown", "keyUp"]) await cdp.command("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode: code })
}

export async function browserPress(key: string) {
  const pane = browserPane()
  return whilePageInteractive(pane, async () => {
    await press(pane.cdp, key)
    return `Pressed ${key}.`
  })
}

export async function browserType(ref: string, text: string, submit?: boolean) {
  const { cdp } = browserPane()
  const id = cdp.ref(ref)
  if (!id) throw new Error(`Unknown or stale ref ${ref}; call browser_snapshot again.`)
  await cdp.command("DOM.focus", { backendNodeId: id })
  await cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: process.platform === "darwin" ? 4 : 2, commands: ["SelectAll"] })
  await cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA" })
  await cdp.command("Input.insertText", { text })
  if (submit) await press(cdp, "Enter")
  return `Typed into ${ref}.`
}

export async function browserScroll(direction = "down", ref?: string) {
  const { cdp } = browserPane()
  const { x, y } = ref ? await box(cdp, ref) : { x: 400, y: 300 }
  const deltaX = direction === "left" ? -600 : direction === "right" ? 600 : 0
  const deltaY = direction === "up" ? -600 : direction === "down" ? 600 : 0
  await cdp.command("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY })
  return `Scrolled ${direction}.`
}

export async function browserHistory(delta: number) {
  const pane = browserPane()
  const history = await pane.cdp.command<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory")
  const entry = history.entries[history.currentIndex + delta]
  if (!entry) throw new Error("No browser history entry in that direction.")
  return whilePageInteractive(pane, async () => {
    let changed = false
    const disposeLoaded = pane.cdp.on("Page.loadEventFired", () => { changed = true })
    const disposeSamePage = pane.cdp.on("Page.navigatedWithinDocument", () => { changed = true })
    try {
      pane.cdp.setRefs(new Map())
      await pane.cdp.command("Page.navigateToHistoryEntry", { entryId: entry.id })
      const deadline = Date.now() + 5000
      while (!changed && !pane.dialog && Date.now() < deadline) await Bun.sleep(75)
      return await browserSnapshot(pane)
    } finally {
      disposeLoaded()
      disposeSamePage()
    }
  })
}

export async function browserScreenshot(sessionId: string | null) {
  const { data } = await browserPane().cdp.command<{ data: string }>("Page.captureScreenshot", { format: "png" })
  const folder = join(tmpdir(), isIncognitoSession(sessionId ?? "") ? "chunky-incognito" : "chunky-browser")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const path = join(folder, `screenshot-${crypto.randomUUID()}.png`)
  await Bun.write(path, Buffer.from(data, "base64"))
  return `Screenshot saved to ${path}`
}

export async function browserEvaluate(expression: string) {
  const pane = browserPane()
  return whilePageInteractive(pane, async () => {
    const text = JSON.stringify(await evaluate(pane.cdp, expression))
    return text.length > 18000 ? text.slice(0, 18000) + "\n[truncated]" : text
  })
}

type WaitOptions = { selector?: string; text?: string; url_contains?: string; network_idle?: boolean; timeout_ms?: number }
export function waitExpression(input: WaitOptions): string {
  const checks: string[] = []
  if (input.selector != null) checks.push(`Boolean(document.querySelector(${JSON.stringify(input.selector)}))`)
  if (input.text != null) checks.push(`(document.body?.innerText ?? "").includes(${JSON.stringify(input.text)})`)
  if (input.url_contains != null) checks.push(`location.href.includes(${JSON.stringify(input.url_contains)})`)
  if (input.network_idle) checks.push('document.readyState === "complete"')
  if (!checks.length) throw new Error("Specify selector, text, url_contains, or network_idle")
  return checks.join(" && ")
}

export async function browserWait(input: WaitOptions) {
  const expression = waitExpression(input)
  const pane = browserPane()
  const deadline = Date.now() + (input.timeout_ms ?? 10_000)
  const started = Date.now()
  if (input.network_idle) await observe(pane)
  while (Date.now() < deadline) {
    if (pane.dialog) throw new Error(`A JavaScript ${pane.dialog.type} dialog is open. Use browser_dialog first.`)
    const networkReady = !input.network_idle || (!pane.requests.size && Date.now() - Math.max(started, pane.lastNetworkChange) >= 500)
    if (networkReady) {
      try {
        if (await evaluate(pane.cdp, expression, Math.max(1, deadline - Date.now()))) return "Wait conditions satisfied."
      } catch (error) {
        // Cross-document navigation can invalidate an evaluation in flight.
        if (!/execution context was destroyed|cannot find context/i.test(String(error))) throw error
      }
    }
    await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())))
  }
  throw new Error("Timed out waiting for the browser conditions.")
}

type ResizeOptions = { width?: number; height?: number; device_scale?: number; mobile?: boolean; reset?: boolean }

export async function resizeBrowser(cdp: Pick<CdpClient, "command">, input: ResizeOptions) {
  if (input.reset) {
    await cdp.command("Emulation.clearDeviceMetricsOverride")
    return "Restored the browser pane's default viewport."
  }
  if (input.width == null || input.height == null) throw new Error("Provide width and height, or set reset to true")
  await cdp.command("Emulation.setDeviceMetricsOverride", {
    width: input.width, height: input.height, deviceScaleFactor: input.device_scale ?? 1, mobile: input.mobile ?? false,
  })
  return `Browser viewport set to ${input.width} × ${input.height}.`
}

export async function setBrowserAppearance(cdp: Pick<CdpClient, "command">, colorScheme: "light" | "dark", reducedMotion?: boolean) {
  const features: { name: string; value: string }[] = [{ name: "prefers-color-scheme", value: colorScheme }]
  if (reducedMotion != null) features.push({ name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" })
  await cdp.command("Emulation.setEmulatedMedia", { features })
  return `Browser appearance set to ${colorScheme}.`
}

export async function browserDialog(action: "accept" | "dismiss", text?: string) {
  const pane = browserPane()
  await pane.cdp.connect()
  if (!pane.dialog) throw new Error("No JavaScript dialog is open.")
  await pane.cdp.command("Page.handleJavaScriptDialog", { accept: action === "accept", ...(text == null ? {} : { promptText: text }) })
  return action === "accept" ? "Accepted JavaScript dialog." : "Dismissed JavaScript dialog."
}

export async function browserConsole(since?: number) {
  const pane = browserPane()
  await observe(pane)
  return JSON.stringify(pane.console.filter((entry) => since == null || entry.timestamp >= since).slice(-20))
}

type Frame = { data: string; elapsed: number }
type Recording = {
  pane: Pane
  sessionId: string
  title: string
  started: number
  frames: Frame[]
  bytes: number
  unsubscribe: () => void
  timer?: ReturnType<typeof setTimeout>
  completion?: Promise<ArtifactVideoEvent>
}
let recording: Recording | undefined
const maxDuration = 60_000
const maxFrameBytes = 32 * 1024 * 1024

export async function startRecording(sessionId: string, title = "Browser recording") {
  if (recording) throw new Error("A recording is already active in the browser pane.")
  const pane = browserPane()
  const active: Recording = { pane, sessionId, title, started: Date.now(), frames: [], bytes: 0, unsubscribe: () => {} }
  recording = active
  active.unsubscribe = pane.cdp.on<{ data: string; sessionId: number }>("Page.screencastFrame", (frame) => {
    void pane.cdp.command("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {})
    const elapsed = Date.now() - active.started
    const previous = active.frames.at(-1)
    if (previous && elapsed - previous.elapsed < 90) return
    if (active.bytes + frame.data.length > maxFrameBytes) {
      void stopRecording(sessionId).catch(() => {})
      return
    }
    active.frames.push({ data: frame.data, elapsed })
    active.bytes += frame.data.length
  })
  try {
    await pane.cdp.command("Page.startScreencast", { format: "png", maxWidth: 960, maxHeight: 540, everyNthFrame: 1 })
    // A stationary page may not produce a screencast frame until it repaints.
    if (!active.frames.length) {
      const { data } = await pane.cdp.command<{ data: string }>("Page.captureScreenshot", { format: "png" }, 2500).catch(() => ({ data: "" }))
      if (data && data.length < maxFrameBytes && !active.frames.length) {
        active.frames.push({ data, elapsed: 0 })
        active.bytes += data.length
      }
    }
    if (!active.completion) active.timer = setTimeout(() => { void stopRecording(sessionId).catch(() => {}) }, maxDuration)
    return "Recording the browser pane for up to 60 seconds. Call browser_recording_stop to publish it sooner."
  } catch (error) {
    active.unsubscribe()
    if (recording === active) recording = undefined
    throw error
  }
}

const frameName = (index: number) => `frame-${String(index).padStart(4, "0")}.png`

async function encodeRecording(active: Recording): Promise<ArtifactVideoEvent> {
  clearTimeout(active.timer)
  active.unsubscribe()
  const durationMs = Math.max(100, Date.now() - active.started)
  await active.pane.cdp.command("Page.stopScreencast", undefined, 2500).catch(() => {})
  if (!active.frames.length) throw new Error("The browser disconnected or produced no recording frames.")

  const artifactId = crypto.randomUUID()
  await mkdir(recordingPath(artifactId, ""), { recursive: true, mode: 0o700 })
  const files: string[] = []
  for (const [i, frame] of active.frames.entries()) {
    const name = frameName(i)
    await Bun.write(recordingPath(artifactId, name), Buffer.from(frame.data, "base64"))
    const duration = ((active.frames[i + 1]?.elapsed ?? durationMs) - frame.elapsed) / 1000
    files.push(`file '${name}'\nduration ${Math.max(0.04, duration)}`)
  }

  let format: ArtifactVideoEvent["format"] = "frames"
  const ffmpeg = Bun.which("ffmpeg")
  if (ffmpeg) {
    const cwd = recordingPath(artifactId, "")
    await Bun.write(join(cwd, "frames.txt"), [...files, `file '${frameName(active.frames.length - 1)}'`].join("\n"))
    try {
      const process = Bun.spawn([ffmpeg, "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", "frames.txt",
        "-vf", "scale=960:540:force_original_aspect_ratio=decrease,pad=960:540:(ow-iw)/2:(oh-ih)/2", "-r", "20",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "recording.mp4"],
      { cwd, stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(25_000) })
      if (await process.exited === 0) {
        format = "mp4"
        await Promise.all(active.frames.map((_, i) => rm(recordingPath(artifactId, frameName(i)), { force: true })))
      } else {
        await rm(recordingPath(artifactId, "recording.mp4"), { force: true })
      }
    } catch { /* The frame player also works when an encoder is unavailable. */ }
    await rm(join(cwd, "frames.txt"), { force: true })
  }
  const event: ArtifactVideoEvent = {
    type: "artifact.video", sessionId: active.sessionId, artifactId, title: active.title, format, durationMs, version: 1,
    frameCount: active.frames.length,
    ...(format === "frames" ? { frameTimesMs: active.frames.map((frame) => frame.elapsed) } : {}),
  }
  publishRecording(event)
  return event
}

export async function stopRecording(sessionId: string): Promise<ArtifactVideoEvent> {
  const active = recording
  if (!active || active.sessionId !== sessionId) throw new Error("This session has no active browser recording.")
  active.completion ??= encodeRecording(active).finally(() => { if (recording === active) recording = undefined })
  return active.completion
}
