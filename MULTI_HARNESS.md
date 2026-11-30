# Multi-harness Chunky: harnesses, orchestration, personas

Chunky sessions can now run on **external coding-agent harnesses** as well as
Chunky's own loop, delegate work across them, search each other, and be owned
by persistent **personas**.

## Harnesses

| Harness | Provider id | Transport | Chunky tools reach it via |
|---|---|---|---|
| Chunky (built-in) | any native id (`anthropic`, `codex`, `grok`, …) | LangGraph / Agent SDK | in-process tools |
| Claude Code | `claude-code` | `@anthropic-ai/claude-agent-sdk`, full Claude Code preset (its tools, CLAUDE.md, skills) | HTTP MCP (sent over stdin) |
| Codex | `codex-cli` | long-lived `codex app-server` (newest installed `codex` wins) | HTTP MCP via `mcp_servers.chunky.*` overrides |
| Cursor | `cursor` | `cursor-agent acp` (ACP) | HTTP MCP in `session/new` |
| Antigravity | `antigravity` | `agy acp` (ACP) | HTTP MCP when advertised |
| Pi | `pi` | `pi --mode rpc` + generated extension | extension that proxies MCP tools |

Harnesses are ordinary providers (`runtime: "harness"`), so the model picker,
pinned selections and REST routes work unchanged. Each harness keeps its own
native session per Chunky session (`harness_sessions` table) and resumes it;
switching harness mid-thread prefixes a transcript handoff. Harnesses run in
full-access mode with approvals auto-accepted. They use the CLIs' existing
sign-ins; nothing new to configure. Pi models are selected with `--model` /
`--thinking` launch flags because Pi's RPC setters overwrite the user's global
defaults.

Code: `packages/server/src/harness/` (`types.ts`, `registry.ts`, `run.ts`,
`drivers/*`). `CHUNKY_FAKE_HARNESS=1` registers a deterministic echo harness
(`fake-harness`) for tests and demos.

## Orchestration (all harnesses + Chunky's loop)

Every harness turn gets a per-session bearer token for Chunky's streamable-HTTP
MCP endpoint at `/mcp` (the server token is never accepted there; browser
origins are refused). Tools (`orchestration/tools.ts`):

- `orchestrator_capabilities` — harnesses (install/auth/models), native providers, repos, personas.
- `delegate_task` — child thread on any harness/model/persona, optional git worktree isolation. The child's final message comes back as `<chunky_task_result>`, waking the parent if idle. Results that land while the parent is busy are coalesced into one turn; child text is escaped. Caps: 6 running tasks per parent, depth 3 (`CHUNKY_MAX_RUNNING_TASKS`, `CHUNKY_MAX_DELEGATION_DEPTH`).
- `task_status`, `task_cancel`, `task_list`.
- `thread_launch` (unlinked thread), `thread_list`, `thread_search` (FTS5 over all threads), `thread_read` (incremental), `thread_send` (re-opens a finished child's task; with `wait` the reply returns inline instead), `thread_wait`, `thread_interrupt`, `thread_update`.
- `workspace_status` — owners, running threads, branch/dirty state for a repo.

Saying "spin up a Neon thread in Antigravity and a review thread in Cursor"
maps to two `delegate_task` calls with `provider: "antigravity"` / `"cursor"`.

## Personas ("owner" agents)

A persona = driver (harness + model) + standing instructions + durable memory +
owned repos/areas/projects + a long-lived **home thread**. Persona-owned
threads get an operating-rules block (trust boundary, delegation discipline,
verify-before-done, feed etiquette). Tools: `persona_list/create/update`,
`persona_message`, `persona_post_update` (the updates feed), `persona_memory`,
`persona_heartbeat`, `persona_wake` (one-shot self-scheduled check-in).
Interval heartbeats skip when nothing changed. Agents cannot edit the persona
they run as; messages from agents are marked as not-from-the-user.

## REST (app)

`GET /api/harnesses`, `GET /api/search?q=`, `GET /api/tasks`, `POST /api/tasks/:id/cancel`,
`GET /api/sessions/:id/tasks|transcript`, `GET|POST /api/sessions/:id/persona`,
`GET|POST /api/personas`, `GET|PATCH|DELETE /api/personas/:id`,
`POST /api/personas/:id/message|home|heartbeat`, `GET /api/personas/:id/updates`, `GET /api/updates`.
Session summaries carry `parentSessionId`, `taskId`, `taskStatus`, `provider`, `model`, `personaId`.

## Tests

`bun test src/orchestration src/harness` (e2e over real HTTP/MCP with the fake
harness, plus driver unit tests). Manual live checks: `drivers/*.manual.ts`.
