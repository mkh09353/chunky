// Deterministic contract checks for the alternate Anthropic Agent SDK loop.
// No network/model call is made here; anthropic.e2e.manual.ts is the live proof.
import type { AgentEvent } from "@chunky/protocol"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { buildSystemPrompt } from "./prompt.ts"
import { resetAppBrowserEndpoint } from "./app-browser.ts"
import {
  buildAnthropicOptions,
  externalMcpConfig,
  assertOAuthOnlyInit,
  runAnthropicAgent,
  runChunkyToolForSdk,
  translateAnthropicMessages,
  type AnthropicRunnerDependencies,
} from "./anthropic-runner.ts"
import { anthropicAuthInfo, anthropicOAuthEnvironment, resetAnthropicAuthState } from "./providers/anthropic-sdk.ts"
import { isReportedProviderAuthError, ProviderAuthError } from "./providers/auth-error.ts"
import { AuthStore } from "./providers/auth-store.ts"
import type { AgentSelection } from "./providers/registry.ts"
import { join } from "node:path"
import { mkdtempSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { toolResult } from "./tools/result.ts"
import { ORCHESTRATION_TOOLS } from "./orchestration/tool-registry.ts"

const selection: AgentSelection = Object.freeze({
  provider: "anthropic",
  model: "sonnet",
  effort: "high",
})

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`FAIL: ${message}`)
}

async function* messages(items: unknown[]): AsyncGenerator<SDKMessage> {
  for (const item of items) yield item as SDKMessage
}

const fakeQuery = (() => {
  throw new Error("fake query should not be called while building options")
}) as AnthropicRunnerDependencies["query"]

async function main() {
  // Keep prompt expectations independent of a developer's real settings file.
  const previousSettings = process.env.CHUNKY_SETTINGS
  const testDir = mkdtempSync(join(tmpdir(), "chunky-anthropic-test-"))
  process.env.CHUNKY_SETTINGS = join(testDir, "settings.json")
  process.env.CHUNKY_AUTH = join(testDir, "auth.json")
  writeFileSync(process.env.CHUNKY_SETTINGS, JSON.stringify({ mcpServers: { gmail: { url: "https://gmailmcp.googleapis.com/mcp/v1", oauth: { clientId: "client", clientSecret: "secret" } } } }))
  const events: AgentEvent[] = []
  const emit = (event: AgentEvent) => events.push(event)
  resetAppBrowserEndpoint()

  const fresh = await buildAnthropicOptions(
    { selection, threadId: "11111111-1111-4111-8111-111111111111", emit },
    {
      query: fakeQuery,
      getSessionInfo: (async () => undefined) as AnthropicRunnerDependencies["getSessionInfo"],
    },
  )
  assert(fresh.systemPrompt === buildSystemPrompt("edit"), "SDK must receive Chunky's exact edit prompt")
  assert(Array.isArray(fresh.tools) && fresh.tools.length === 0, "all Claude built-in tools must be disabled")
  assert(Array.isArray(fresh.settingSources) && fresh.settingSources.length === 0, "filesystem settings must be disabled")
  assert(fresh.strictMcpConfig === true, "only Chunky's explicitly configured MCP server may be loaded")
  assert(fresh.permissionMode === "dontAsk", "only pre-approved Chunky MCP tools should run")
  assert(fresh.allowedTools?.length === 1 && fresh.allowedTools[0] === "mcp__chunky__*", "only Chunky MCP is allowed")
  assert(fresh.sessionId === "11111111-1111-4111-8111-111111111111", "fresh sessions use Chunky's UUID")
  assert(!fresh.resume, "fresh sessions must not resume")
  assert(fresh.env?.ANTHROPIC_API_KEY === undefined, "API-key auth must be removed")
  assert(fresh.env?.ANTHROPIC_AUTH_TOKEN === undefined, "bearer API auth must be removed")
  assert(fresh.env?.ANTHROPIC_BASE_URL === undefined, "custom API routing must be removed")
  assert(fresh.env?.ANTHROPIC_PROFILE === undefined, "alternate Anthropic auth profiles must be removed")
  assert(fresh.env?.CLAUDE_CODE_USE_GATEWAY === undefined, "enterprise gateway auth must be removed")
  assert(fresh.mcpServers?.chunky?.type === "sdk", "Chunky tools must be an in-process SDK MCP server")
  assert(fresh.mcpServersDelivery === "initialize", "external MCP credentials must be passed over SDK initialization")
  const repositoryLess = await buildAnthropicOptions(
    { selection, threadId: "22222222-2222-4222-8222-222222222222", emit, repositoryLess: true },
    {
      query: fakeQuery,
      getSessionInfo: (async () => undefined) as AnthropicRunnerDependencies["getSessionInfo"],
    },
  )
  const repositoryLessTools = Object.keys((repositoryLess.mcpServers?.chunky as any).instance._registeredTools)
  assert(repositoryLess.cwd === homedir(), "repository-less SDK runs must use the user's home directory")
  assert(repositoryLessTools.includes("bash") && repositoryLessTools.includes("read") && repositoryLessTools.includes("write") && repositoryLessTools.includes("edit"), "repository-less SDK runs must retain filesystem tools")
  assert(repositoryLess.allowedTools?.includes("mcp__chunky__*"), "repository-less SDK runs must allow the full Chunky MCP tool set")
  assert(typeof repositoryLess.systemPrompt === "string" && repositoryLess.systemPrompt.includes("No repository is pinned") && repositoryLess.systemPrompt.includes("clone, fetch, or inspect anything"), "repository-less SDK runs must receive permissive home-directory guidance")
  AuthStore.remove("mcp-gmail")
  const unauthorized = await externalMcpConfig()
  assert(Object.keys(unauthorized.servers).length === 0 && unauthorized.allowedTools.length === 0, "unauthorized MCP servers must be absent")
  const initMessage = { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__gmail__list"] } as any
  let rejected = false
  try { assertOAuthOnlyInit(initMessage) } catch { rejected = true }
  assert(rejected, "unauthorized Gmail tools must be rejected")
  AuthStore.set("mcp-gmail", { type: "oauth", access: "fake-access", refresh: "fake-refresh", expires: Date.now() + 120_000 })
  const configured = await externalMcpConfig()
  assert(configured.allowedTools.includes("mcp__gmail__*"), "authorized Gmail tools must be allowed")
  assert((configured.servers.gmail as any).headers.Authorization === "Bearer fake-access", "authorized Gmail server receives bearer token")
  assertOAuthOnlyInit(initMessage)
  AuthStore.remove("mcp-gmail")
  const registeredTools = Object.keys((fresh.mcpServers?.chunky as any).instance._registeredTools).sort()
  const sidekickSchema = (fresh.mcpServers?.chunky as any).instance._registeredTools.sidekick.inputSchema
  assert(sidekickSchema.safeParse({ task: "frontend brief", seat: "frontend", detach: true }).success, "Anthropic sidekick MCP schema must accept detach=true")
  assert(!sidekickSchema.safeParse({ task: "frontend brief", detach: "yes" }).success, "Anthropic sidekick MCP schema must reject non-boolean detach")
  assert(
    JSON.stringify(registeredTools) === JSON.stringify([
      "bash", "compact_context", "create_goal", "edit", "fffind", "ffgrep", "get_context_remaining", "get_delegate_status", "get_goal", "get_task_output", "goal_blocked",
      "goal_complete", "kill_task", "load_skill", "manage_models", "manage_providers", "manage_skill_repos", "monitor", "notes", "papercut", "rate_delegate", "read", "recall", "remember", "review", "search_skills",
      "ship_goal", "sidekick", "spawn_thread", "stop_delegate", "update_todos", "workflow", "write",
      ...ORCHESTRATION_TOOLS.map(({ name }) => name),
    ].sort()),
    `SDK MCP registered tool set mismatch: ${registeredTools.join(", ")}`,
  )
  assert(["request_secret", "list_secrets", "delete_secret", "usage_holds"].every((name) => registeredTools.includes(name)), "the SDK loop must expose the secrets and hold tools")

  process.env.CHUNKY_FILE_TOOL_PROFILE = "hashline"
  const hashline = await buildAnthropicOptions(
    { selection, threadId: "33333333-3333-4333-8333-333333333333", emit },
    { query: fakeQuery, getSessionInfo: (async () => undefined) as AnthropicRunnerDependencies["getSessionInfo"] },
  )
  assert(hashline.systemPrompt === buildSystemPrompt("edit", false, process.cwd(), { fileToolProfile: "hashline" }), "hashline SDK prompt must match its bound file tools")
  const hashlineEditSchema = (hashline.mcpServers?.chunky as any).instance._registeredTools.edit.inputSchema
  assert(hashlineEditSchema.safeParse({ path: "a.ts", edits: [{ op: "write", content: "x" }] }).success, "hashline edit schema must accept hashline operations")
  assert(!hashlineEditSchema.safeParse({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] }).success, "hashline edit schema must reject standard edits")
  delete process.env.CHUNKY_FILE_TOOL_PROFILE

  const resumed = await buildAnthropicOptions(
    {
      selection,
      threadId: "22222222-2222-4222-8222-222222222222",
      emit,
      eventThreadId: "child",
    },
    {
      query: fakeQuery,
      getSessionInfo: (async () => ({
        sessionId: "22222222-2222-4222-8222-222222222222",
        summary: "test session",
        lastModified: Date.now(),
      })) as AnthropicRunnerDependencies["getSessionInfo"],
    },
  )
  assert(resumed.resume === "22222222-2222-4222-8222-222222222222", "existing SDK sessions must resume")
  assert(!resumed.sessionId, "resumed sessions must not start a duplicate session")

  const final = await translateAnthropicMessages(
    messages([
      {
        type: "system",
        subtype: "init",
        apiKeySource: "oauth",
        tools: ["mcp__chunky__read", "mcp__chunky__bash"],
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello " } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "oauth" } },
      },
      { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "max_tokens" } } },
      { type: "stream_event", event: { type: "message_stop" } },
      { type: "result", subtype: "success", result: "hello oauth" },
    ]),
    "child-thread",
    emit,
  )
  assert(final === "hello oauth", "streamed text must be returned")
  assert(events.some((event) => event.type === "message.start" && event.threadId === "child-thread"), "child start tagged")
  assert(events.some((event) => event.type === "message.delta" && event.text === "oauth"), "text delta emitted")
  assert(events.some((event) => event.type === "message.end" && event.threadId === "child-thread" && event.reason === "max_tokens"), "child end reason tagged")

  let rejectedApiKey = false
  try {
    await translateAnthropicMessages(
      messages([{ type: "system", subtype: "init", apiKeySource: "user", tools: ["mcp__chunky__read"] }]),
      undefined,
      emit,
    )
  } catch (err) {
    rejectedApiKey = String(err).includes("expected Claude OAuth")
  }
  assert(rejectedApiKey, "non-OAuth SDK initialization must fail closed")

  const accountQuery = (account: { subscriptionType?: string | null; apiProvider?: string }, stream: unknown[] = []) => ((() => {
    const q = messages(stream) as any
    q.accountInfo = async () => account
    q.close = () => {}
    return q
  }) as unknown as AnthropicRunnerDependencies["query"])
  const accountRequest = { selection, threadId: "44444444-4444-4444-8444-444444444444", prompt: "test", emit, freshSession: true }
  const accountDependencies = (account: { subscriptionType?: string | null; apiProvider?: string }, stream?: unknown[]): AnthropicRunnerDependencies => ({
    query: accountQuery(account, stream),
    getSessionInfo: (async () => undefined) as AnthropicRunnerDependencies["getSessionInfo"],
  })
  let nativeAuthFailure = false
  try {
    await runAnthropicAgent(accountRequest, accountDependencies(
      { subscriptionType: null, apiProvider: "firstParty" },
      [
        { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] },
        { type: "result", subtype: "error", errors: ["Failed to authenticate: OAuth session expired and could not be refreshed"] },
      ],
    ))
  } catch (err) {
    nativeAuthFailure = String(err).includes("Failed to authenticate: OAuth session expired and could not be refreshed") &&
      !String(err).includes("Claude subscription OAuth is not active")
  }
  assert(nativeAuthFailure, "missing subscription must not mask the SDK's native authentication failure")

  // One sign-in failure → exactly one actionable provider-auth bubble, even
  // though the SDK reports it three times (assistant error code, failed
  // result, thrown stream error) and the runner adds a "no output" failure.
  {
    const authEvents: AgentEvent[] = []
    let thrown: unknown
    async function* failingStream(): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] } as SDKMessage
      yield { type: "assistant", error: "authentication_failed", message: { content: [] } } as unknown as SDKMessage
      yield { type: "result", subtype: "error_during_execution", errors: ["Failed to authenticate. API Error: 401 OAuth access token is invalid."] } as unknown as SDKMessage
      throw new Error("Claude Code returned an error result: Failed to authenticate. API Error: 401 OAuth access token is invalid.")
    }
    try {
      await translateAnthropicMessages(failingStream(), "sidekick-thread", (event) => authEvents.push(event))
    } catch (err) { thrown = err }
    const errors = authEvents.filter((event) => event.type === "error")
    assert(errors.length === 1, `auth failure must emit exactly one error event, got ${errors.length}: ${JSON.stringify(errors)}`)
    const only = errors[0] as Extract<AgentEvent, { type: "error" }>
    assert(only.code === "provider-auth" && only.provider === "anthropic", "auth error must be tagged provider-auth/anthropic")
    assert(only.threadId === "sidekick-thread", "auth error must stay on the delegate thread")
    assert(only.message === "Claude: Failed to authenticate. API Error: 401 OAuth access token is invalid.", `auth error must prefer the result's specific text, got ${only.message}`)
    assert(thrown instanceof ProviderAuthError && thrown.emitted && thrown.provider === "anthropic", "runner must throw a marked ProviderAuthError so callers skip the duplicate bubble")
    assert(isReportedProviderAuthError(thrown), "thrown auth error must read as already reported")
    assert(anthropicAuthInfo({ isReady: () => true }).state === "expired", "a live auth failure must be remembered as expired for /api/auth status")
    resetAnthropicAuthState()

    // A failed result with no thrown stream error still ends in ONE bubble and
    // a marked "no output" error.
    const resultOnly: AgentEvent[] = []
    let resultThrown: unknown
    try {
      await translateAnthropicMessages(messages([
        { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] },
        { type: "result", subtype: "error", errors: ["Failed to authenticate: OAuth session expired and could not be refreshed"] },
      ]), undefined, (event) => resultOnly.push(event))
    } catch (err) { resultThrown = err }
    assert(resultOnly.filter((event) => event.type === "error").length === 1, "result-only auth failure must emit one error event")
    assert(isReportedProviderAuthError(resultThrown) && String(resultThrown).includes("OAuth session expired and could not be refreshed"), "no-output auth failure must be marked and keep the detail")
    resetAnthropicAuthState()

    // The real SDK shape for a signed-out CLI: assistant code, then a "success"
    // result with is_error carrying the text, then the SDK's thrown wrapper.
    const signedOut: AgentEvent[] = []
    let signedOutThrown: unknown
    async function* signedOutStream(): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] } as SDKMessage
      yield { type: "assistant", error: "authentication_failed", message: { content: [] } } as unknown as SDKMessage
      yield { type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" } as unknown as SDKMessage
      throw new Error("Claude Code returned an error result: Not logged in · Please run /login")
    }
    try { await translateAnthropicMessages(signedOutStream(), undefined, (event) => signedOut.push(event)) } catch (err) { signedOutThrown = err }
    const signedOutErrors = signedOut.filter((event) => event.type === "error") as Extract<AgentEvent, { type: "error" }>[]
    assert(signedOutErrors.length === 1 && signedOutErrors[0]!.message === "Claude: Not logged in to Claude", `signed-out CLI must emit one human bubble, got ${JSON.stringify(signedOutErrors)}`)
    assert(!signedOut.some((event) => event.type === "message.delta"), "the is_error result text must never render as assistant prose")
    assert(isReportedProviderAuthError(signedOutThrown), "signed-out failure must throw a marked error")
    assert(anthropicAuthInfo({ isReady: () => false }).state === "missing", "a signed-out CLI must be remembered as missing")
    resetAnthropicAuthState()

    // An assistant auth code that never gets a result is still one bubble.
    const codeOnly: AgentEvent[] = []
    let codeThrown: unknown
    try {
      await translateAnthropicMessages(messages([
        { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] },
        { type: "assistant", error: "authentication_failed", message: { content: [] } },
      ]), undefined, (event) => codeOnly.push(event))
    } catch (err) { codeThrown = err }
    const codeErrors = codeOnly.filter((event) => event.type === "error") as Extract<AgentEvent, { type: "error" }>[]
    assert(codeErrors.length === 1 && codeErrors[0]!.code === "provider-auth" && /expired or invalid/.test(codeErrors[0]!.message), "assistant-only auth code must emit one human bubble")
    assert(isReportedProviderAuthError(codeThrown), "assistant-only auth code must throw a marked error")
    resetAnthropicAuthState()

    // Non-auth failures keep the existing generic bubbles.
    const generic: AgentEvent[] = []
    try {
      await translateAnthropicMessages(messages([
        { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] },
        { type: "assistant", error: "rate_limit", message: { content: [] } },
        { type: "result", subtype: "error", errors: ["API Error: 429 rate limited"] },
      ]), undefined, (event) => generic.push(event))
    } catch (err) { assert(!(err instanceof ProviderAuthError), "rate limits are not auth failures") }
    assert(generic.filter((event) => event.type === "error").length === 2, "non-auth failures keep their existing error events")
    assert(anthropicAuthInfo({ isReady: () => true }).state === "ok", "non-auth failures must not touch the verified auth state")
  }
  const firstPartyWithoutSubscription = await runAnthropicAgent(accountRequest, accountDependencies(
    { subscriptionType: null, apiProvider: "firstParty" },
    [
      { type: "system", subtype: "init", apiKeySource: "none", tools: ["mcp__chunky__read"] },
      { type: "assistant", message: { content: [{ type: "text", text: "first-party account accepted" }] } },
      { type: "result", subtype: "success", result: "first-party account accepted", usage: {} },
    ],
  ))
  assert(firstPartyWithoutSubscription === "first-party account accepted", "first-party SDK accounts must not require an optional subscriptionType")
  let rejectedProvider = false
  try {
    await runAnthropicAgent(accountRequest, accountDependencies({ subscriptionType: "pro", apiProvider: "vertex" }))
  } catch (err) {
    rejectedProvider = String(err).includes("using vertex") && String(err).includes("first-party Claude subscription OAuth")
  }
  assert(rejectedProvider, "explicit non-first-party SDK providers must remain rejected distinctly")

  const toolEvents: AgentEvent[] = []
  const toolResponse = await runChunkyToolForSdk(
    "test_tool",
    { value: 1 },
    async () => toolResult("model-only text", { raw: { kind: "test", value: 1 } }),
    (event) => toolEvents.push(event),
  )
  assert(toolResponse.content[0]?.text === "model-only text", "Anthropic tool content must contain only promptText")
  assert(toolResponse.isError !== true, "successful Anthropic tool result must not be marked as an error")
  assert(
    toolEvents.some((event) =>
      event.type === "tool.end" &&
      event.output === "model-only text" &&
      (event.raw as any)?.kind === "test"
    ),
    "Anthropic tool.end must carry raw separately from output",
  )
  const failedToolResponse = await runChunkyToolForSdk(
    "test_tool",
    {},
    async () => toolResult("rejected", { ok: false }),
    () => {},
  )
  assert(failedToolResponse.isError === true, "ok:false Anthropic tool result must be marked as an error")
  const thrownToolResponse = await runChunkyToolForSdk(
    "test_tool",
    {},
    async () => { throw new Error("boom") },
    () => {},
  )
  assert(thrownToolResponse.isError === true && thrownToolResponse.content[0]?.text === "boom", "thrown Anthropic tool error must remain an MCP error")

  const env = anthropicOAuthEnvironment()
  assert(env.CLAUDE_AGENT_SDK_CLIENT_APP === "chunky-cli/0.0.0", "SDK client app must be identified")
  console.log("PASS: Anthropic SDK uses OAuth, Chunky's prompt/tools, streaming events, and durable resume")
  if (previousSettings === undefined) delete process.env.CHUNKY_SETTINGS
  else process.env.CHUNKY_SETTINGS = previousSettings
}

await main()
