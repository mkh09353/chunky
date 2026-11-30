import { describe, expect, test } from "bun:test"
import { interestingOutline, validateHttpUrl, type CdpNode } from "./cdp.ts"

describe("browser CDP pure helpers", () => {
  test("validates navigation URLs", () => {
    expect(validateHttpUrl("https://example.com")).toBeNull()
    expect(validateHttpUrl("http://localhost:4599")).toBeNull()
    expect(validateHttpUrl("file:///tmp/x")).toBe("URL must use http or https")
    expect(validateHttpUrl("not a url")).toBe("URL must be a valid http(s) URL")
  })
  test("renders interesting accessibility nodes and refs", () => {
    const nodes: CdpNode[] = [
      { backendDOMNodeId: 1, role: { value: "button" }, name: { value: "Save" } },
      { backendDOMNodeId: 2, role: { value: "textbox" }, name: { value: "Name" }, value: { value: "Ada" } },
      { backendDOMNodeId: 3, role: { value: "generic" }, name: { value: "" } },
    ]
    const result = interestingOutline(nodes)
    expect(result.text).toContain('button "Save" [e1]')
    expect(result.text).toContain('textbox "Name" value="Ada" [e2]')
    expect(result.refs.get("e1")).toBe(1)
    expect(result.refs.get("e2")).toBe(2)
  })
})

test("builds CDP commands for viewport and appearance overrides", async () => {
  const { resizeBrowser, setBrowserAppearance } = await import("./orchestration/features/preview-browser.ts")
  const calls: [string, unknown][] = []
  const cdp = { async command<T>(method: string, params?: unknown) { calls.push([method, params]); return {} as T } }
  await resizeBrowser(cdp, { width: 390, height: 844, device_scale: 2, mobile: true })
  await resizeBrowser(cdp, { reset: true })
  await setBrowserAppearance(cdp, "dark", true)
  expect(calls).toEqual([
    ["Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }],
    ["Emulation.clearDeviceMetricsOverride", undefined],
    ["Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }, { name: "prefers-reduced-motion", value: "reduce" }] }],
  ])
})

test("wait inputs are passed as literal CSS and text arguments", async () => {
  const { waitExpression } = await import("./orchestration/features/preview-browser.ts")
  expect(waitExpression({ selector: 'a[data-value="x"]', text: '"dial"', url_contains: "#ready", network_idle: true })).toBe(
    'Boolean(document.querySelector("a[data-value=\\"x\\"]")) && (document.body?.innerText ?? "").includes("\\"dial\\"") && location.href.includes("#ready") && document.readyState === "complete"',
  )
  expect(() => waitExpression({ timeout_ms: 20 })).toThrow("Specify")
})
