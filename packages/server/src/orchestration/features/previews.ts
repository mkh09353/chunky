import { z } from "zod"
import { getAppBrowserEndpoint, type AppBrowserTier } from "../../app-browser.ts"
import { validateHttpUrl } from "../../cdp.ts"
import { isIncognitoSession } from "../../incognito.ts"
import { emitLiveToSession } from "../../session-bus.ts"
import { Store } from "../../store.ts"
import type { OrchestrationContext, OrchestrationTool, RouteHandler } from "../tool-types.ts"
import { ARTIFACT_ID, MAX_HTML_BYTES, artifactRoute, saveHtml } from "./preview-artifacts.ts"
import {
  browserClick, browserConsole, browserDialog, browserEvaluate, browserHistory,
  browserNavigate, browserPane, browserPress, browserScreenshot, browserScroll,
  browserSnapshot, browserType, browserWait, resizeBrowser,
  setBrowserAppearance, startRecording, stopRecording,
} from "./preview-browser.ts"

const title = z.string().trim().min(1).max(200).optional()
const path = z.string().min(1).max(4096)
const artifactShape = {
  artifact_id: z.string().regex(ARTIFACT_ID).optional().describe("Reuse an HTML artifact in this session to publish a new version."),
  title,
  height: z.number().int().min(80).max(2000).optional().describe("Initial frame height in pixels."),
  kind: z.enum(["chart", "mockup", "page"]).optional(),
}

function requireSession({ sessionId }: OrchestrationContext): string {
  if (!sessionId || !Store.exists(sessionId)) throw new Error("This tool requires an active Chunky session.")
  return sessionId
}

function artifactSession(ctx: OrchestrationContext): string {
  const sessionId = requireSession(ctx)
  if (isIncognitoSession(sessionId)) throw new Error("Persistent artifacts are unavailable in incognito sessions.")
  return sessionId
}

function checkedUrl(url: string): string {
  const error = validateHttpUrl(url)
  if (error) throw new Error(error)
  return url
}

export function browserToolAvailable(name: string, tier: AppBrowserTier): boolean {
  if (name === "open_app_browser") return tier != null
  if (name.startsWith("browser_")) return tier === "cdp"
  return true
}

export const TOOLS: OrchestrationTool[] = [
  {
    name: "html_render",
    description: "Show HTML inline in the thread as an interactive chart, mockup or page. Pass HTML or a workspace file (up to 5 MiB). Inline scripts/styles and jsDelivr, cdnjs and unpkg libraries are supported. Use html_preview for relative assets. Reuse the returned artifact_id to update the same card.",
    shape: { html: z.string().max(MAX_HTML_BYTES).optional(), path: path.optional(), ...artifactShape },
    async handler(ctx, input) {
      const id = artifactSession(ctx)
      const event = saveHtml(id, Store.workspaceOf(id), input, false)
      return JSON.stringify({ artifact_id: event.artifactId, version: event.version, title: event.title })
    },
  },
  {
    name: "html_preview",
    description: "Show a workspace HTML file inline with read-only relative CSS, scripts, images, fonts and media inside its directory. HTML is snapshotted, relative assets are read from disk. Reuse artifact_id to update the card.",
    shape: { path, ...artifactShape },
    async handler(ctx, input) {
      const id = artifactSession(ctx)
      const event = saveHtml(id, Store.workspaceOf(id), input, true)
      return JSON.stringify({ artifact_id: event.artifactId, version: event.version, title: event.title })
    },
  },
  {
    name: "open_app_browser",
    description: "Open an HTTP(S) URL in the user's Chunky desktop browser pane. Works with native and CEF views.",
    shape: { url: z.string() },
    async handler(ctx, { url }) {
      checkedUrl(url)
      if (!getAppBrowserEndpoint()) throw new Error("The Chunky desktop app isn't running. Open the app first.")
      emitLiveToSession(requireSession(ctx), { type: "app.open_url", url })
      return `Opened ${url} in the user's app browser.`
    },
  },
  {
    name: "browser_navigate",
    description: "Navigate the Chunky desktop browser pane to an HTTP(S) URL and snapshot the page. Browser controls require a CEF pane.",
    shape: { url: z.string() },
    async handler(_ctx, { url }) { return browserNavigate(checkedUrl(url)) },
  },
  {
    name: "browser_snapshot", description: "Read the browser pane's accessibility snapshot and element refs.",
    shape: {}, readOnly: true, async handler() { return browserSnapshot() },
  },
  {
    name: "browser_click", description: "Click an element by ref from browser_snapshot.",
    shape: { ref: z.string() }, async handler(_ctx, { ref }) { return browserClick(ref) },
  },
  {
    name: "browser_type", description: "Replace an input's contents by ref, optionally submitting it.",
    shape: { ref: z.string(), text: z.string(), submit: z.boolean().optional() },
    async handler(_ctx, { ref, text, submit }) { return browserType(ref, text, submit) },
  },
  {
    name: "browser_press_key", description: "Press Enter, Tab, Escape, an arrow key, Backspace, Delete, Home or End in the browser pane.",
    shape: { key: z.string() }, async handler(_ctx, { key }) { return browserPress(key) },
  },
  {
    name: "browser_scroll", description: "Scroll the browser pane, optionally near an element ref.",
    shape: { direction: z.enum(["up", "down", "left", "right"]).optional(), ref: z.string().optional() },
    async handler(_ctx, { direction, ref }) { return browserScroll(direction, ref) },
  },
  {
    name: "browser_back", description: "Go back in the browser pane history.",
    shape: {}, async handler() { return browserHistory(-1) },
  },
  {
    name: "browser_forward", description: "Go forward in the browser pane history.",
    shape: {}, async handler() { return browserHistory(1) },
  },
  {
    name: "browser_screenshot", description: "Save a PNG screenshot of the Chunky desktop browser pane and return its local path.",
    shape: {}, readOnly: true, async handler(ctx) { return browserScreenshot(ctx.sessionId) },
  },
  {
    name: "browser_evaluate", description: "Run a JavaScript expression in the desktop browser pane and return its value.",
    shape: { expression: z.string() }, async handler(_ctx, { expression }) { return browserEvaluate(expression) },
  },
  {
    name: "browser_wait_for", description: "Wait for all specified conditions in the browser pane. Network idle means no tracked requests for 500 ms.",
    shape: {
      selector: z.string().min(1).max(4096).optional(), text: z.string().min(1).max(4096).optional(),
      url_contains: z.string().min(1).max(4096).optional(), network_idle: z.boolean().optional(),
      timeout_ms: z.number().int().min(100).max(30_000).optional(),
    },
    readOnly: true, async handler(_ctx, input) { return browserWait(input) },
  },
  {
    name: "browser_resize", description: "Emulate a browser viewport in CSS pixels, or set reset:true to clear it.",
    shape: {
      width: z.number().int().min(1).max(4096).optional(), height: z.number().int().min(1).max(4096).optional(),
      device_scale: z.number().min(0.25).max(4).optional(), mobile: z.boolean().optional(), reset: z.boolean().optional(),
    },
    async handler(_ctx, input) { return resizeBrowser(browserPane().cdp, input) },
  },
  {
    name: "browser_set_appearance", description: "Emulate a light or dark color scheme and, optionally, reduced motion.",
    shape: { color_scheme: z.enum(["light", "dark"]), reduced_motion: z.boolean().optional() },
    async handler(_ctx, input) { return setBrowserAppearance(browserPane().cdp, input.color_scheme, input.reduced_motion) },
  },
  {
    name: "browser_dialog", description: "Accept or dismiss the browser pane's current JavaScript dialog, with optional prompt text.",
    shape: { action: z.enum(["accept", "dismiss"]), prompt_text: z.string().max(4096).optional() },
    async handler(_ctx, input) { return browserDialog(input.action, input.prompt_text) },
  },
  {
    name: "browser_recording_start", description: "Record the desktop browser pane for up to 60 seconds, or until browser_recording_stop.",
    shape: { title },
    async handler(ctx, input) { return startRecording(artifactSession(ctx), input.title) },
  },
  {
    name: "browser_recording_stop", description: "Stop this session's browser recording and publish an inline playback card.",
    shape: {},
    async handler(ctx) {
      const event = await stopRecording(artifactSession(ctx))
      return JSON.stringify({ artifact_id: event.artifactId, format: event.format, duration_ms: event.durationMs })
    },
  },
  {
    name: "browser_console", description: "Read recent browser console messages and JavaScript exceptions. since is Unix epoch milliseconds.",
    shape: { since: z.number().min(0).optional() }, readOnly: true,
    async handler(_ctx, input) { return browserConsole(input.since) },
  },
]

export const ROUTES: RouteHandler[] = [artifactRoute]
