# Kernel support

Checked **2026-12-30** against upstream releases and the npm default tags. Host pins the Claude and Pi SDKs and tests with the pinned Codex CLI. Other native executables and the Gateway belong to the runtime owner. Discovery describes the connected installation, which can differ from the versions below.

| Kernel | Integration version | Shared integration |
| --- | --- | --- |
| Codex | [0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0) | App-server, MCP task progress, paginated turns, items, deferred images and tool outputs, metadata, per-call JSON tool results, subagent attribution, native controls and full-duplex extensions |
| Claude Agent | [SDK 0.3.358](https://github.com/anthropics/claude-agent-sdk-typescript/releases/tag/v0.3.358), engine 2.1.358 | SDK lifecycle, permissions, MCP tools, session info, rename and local archive/restore |
| Pi | [1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0) | Native JSONL sessions, read, rename, fork in the selected store, extension hooks, nested/deferred tools, steering and compaction |
| OpenCode | [2.7.0](https://github.com/anomalyco/opencode/releases/tag/v2.7.0) | ACP resume/history/fork/delete, attributed child updates, native session metadata, model/config controls, MCP and compaction |
| Kimi Code | [2.12.0](https://github.com/MoonshotAI/kimi-code/releases/tag/%40moonshot-ai%2Fkimi-code%402.12.0) | Negotiated text steering, ACP notices, load/fork/delete, native permission and form elicitation, MCP tools and `/compact` receipt |
| Antigravity | [CLI 1.6.6](https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json) (`agy acp`) | ACP resume/load/list/fork, negotiated audio and images, model, thinking and mode config, permission requests, MCP, steering only with explicit _meta.steering.supported and local transcript verification for compaction. No delete |
| DeepSeek Harness | [@deepseek-ai/dsh 0.4.0-rc.2](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.4.0-rc.2) | ACP resume/list, model and reasoning options, permission requests and MCP. No history replay, fork, deletion, steering or compaction |
| Hermes | [1.1.2](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.2) | Canonical gateway over ACP, negotiated session operations, native config, cumulative usage and MCP |
| OpenClaw | [2026.12.24](https://github.com/openclaw/openclaw/releases/tag/v2026.12.24) | Gateway protocol 4, session operations, approvals, opt-in questions, product plugin, fast mode, structured errors and in-turn steering |

## What was exercised

`npm test` uses protocol, SDK and provider fixtures. `npm run test:package` installs the archive in an independent consumer and runs the editor against all nine adapters. It also generates the pinned Codex app-server schema and exercises its wire methods alongside the historical inventory. This checks transport coverage, including new requests and notifications. Individual native operations still depend on permissions, configuration and account eligibility.

December 30 probes used disposable macOS workspaces and synthetic messages. The versions above identify the actual CLIs, SDKs or source tags used.

- **Live providers** completed two turns on the same native session with Codex, OpenCode and Antigravity. The installed Codex editor also rejected an edit, saved an approved edit and resumed after restart. In Auto mode, Antigravity called a Host tool marked read-only and non-destructive once without requesting approval.
- **Local deterministic providers** exercised Claude's bundled engine, Pi, Kimi and DeepSeek across Host restarts. Claude preserved two text blocks and supported history, rename, archive and restore. Pi reloaded its native history. A separate Pi live request hit the provider's spending limit. DeepSeek resumed via ACP.
- **Kimi** acknowledged an injected message during a pending prompt. The provider received it before completion and again in the resumed transcript. A history read preserved an additional directory and a third turn continued on the same native session.
- **Hermes** completed two turns and a history read with a local provider and a separately launched sessions-only Gateway from the v1.1.2 source tag. Automatic Gateway startup failed on this machine and a cold model discovery timed out. The ACP result does not establish support for HTTP-only controls.
- **OpenClaw** passed protocol 4 fixtures. The 2026.12.24 package validators accepted Host requests for connect, agent, wait, approval resolution, session list and resolve, steering and chat history. Native Gateway startup failed during SQLite inspection (`EPIPE`) and separate launches ended with `SIGKILL`. No native turn completed.

### Codex saved history and task progress

A local Responses provider and an HTTP MCP Tasks server exercised the pinned app-server with `mcp_2026_07_28` enabled for the probe. Sixteen turns each carried a synthetic 320 × 320 PNG and one successful MCP call with 46 KB of plain text. All 32 progress messages matched their original tool IDs. Each image and saved output was fetched separately and matched the inline content.

| Read of the same 16 turns | Inline bytes | Deferred bytes |
| --- | ---: | ---: |
| Turn summaries | 13,164,212 | 40,692 |
| Item pages, one per turn | 14,644,790 | 48,822 |

Bytes measure serialized Host pages, including their native payloads. Across six alternating pairs of warm summary reads, median time was 55 ms inline and 11 ms deferred. Actual savings depend on image size, selected outputs and how many are later fetched. See [deferred reads](common-api.md#deferred-codex-history).

A separate December 14 check on macOS used Antigravity CLI 1.5.28 with a local simulated model provider. The native command and HTTP compact control both produced a completed checkpoint. The next model request included the test summary. The check also covered a Host restart, cancellation, provider failures during normal work and summarization, and a model response quoting an executor error.

The normal test commands require no provider credentials. Set `AGENT_HOST_NATIVE_PROBE=1` for the separate Codex model probe. Reports, credentials and native transcripts stay outside the archive.

## Upgrade boundaries

- **Pi uses the coding-agent SDK.** The CLI and Host use the same native session format, settings and model registry.
- **ACP capabilities are negotiated.** Native `session/resume` is preferred when advertised, otherwise supported `session/load` is used. Historical load notifications are not emitted as the current answer. Unsupported additional directories, images or controls fail explicitly. A protocol specification alone does not imply a Kernel implements a feature.
- **[Kimi steering](https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai%2Fkimi-code%402.12.0/docs/zh/reference/kimi-acp.md)** requires explicit `_meta.steering.supported` in the initialization result or its `agentCapabilities`. Only `injected` confirms delivery. A `promptRequired` outcome leaves the input unconsumed. Host never sends a second prompt automatically. Kimi locks a session to one process. With resume enabled, Host releases its idle session for isolated replay and resumes it on the next turn.
- **OpenCode goals** arrive as native `session_info_update` metadata under `_meta["opencode/goal"]`. A null value clears the goal. Kimi retry notices remain native updates and do not contribute to the answer.
- **DeepSeek Harness runs `dsh acp`.** Install `npm install --global @deepseek-ai/dsh@0.4.0-rc.2` and configure the official provider with `DEEPSEEK_API_KEY`. The default registry release is a release candidate. Select a model using the ACP menu's value (for example `["deepseek-official","deepseek-v4-pro"]`) or its unique display name. The available reasoning levels depend on the selected model. DSH uses `session/resume` for persisted conversations and exposes no ACP history replay.
- **Antigravity is `agy acp` through the shared ACP adapter.** `model` takes an ID of the native model selector (`gemini-4-neon`) or the CLI's ID that carries a thinking level (`gemini-4-neon-high`); `effort` is the native `thought_level` option and is refused when the selected model does not offer it; `config.mode` is the native permission mode (`default`, `accept-edits`, `auto`, `plan`). The server ignores `model` in `session/new`, so Host sets these through `session/set_config_option` on every turn. It asks through `session/request_permission` with `allow`/`deny` option IDs. In [Auto mode](https://antigravity.google/docs/changelog/?tab=cli), eligible personal accounts can run MCP tools with `readOnlyHint: true` and `destructiveHint: false` without prompting. Native ask and deny rules still apply. Host forwards annotations and answers only through the configured interaction handler. Host verifies `/compact` against the new command and completed system checkpoint in the local [session transcript](api.md#acp-controls-and-questions). Sign-in is the CLI's own (`agy acp --login`, the OS keyring or its file fallback under `~/.gemini`); Host does not manage it.
- **Hermes defaults to its canonical Gateway.** The `hermes acp` viewer uses the active profile and negotiates session operations. Native `reasoning_effort` and `service_tier` are applied only where available. Prompt usage counters describe the whole session. Do not sum them across turns.
- **OpenClaw product tools use its official plugin API.** They require a local Gateway plus the bundled plugin. The browser-only `toolBindings` route is not impersonated. Product names are arguments to one manifest-declared native tool. Scoped leases, tokens and native invocation guards limit callbacks to the active product turn. A deleted bound native session fails instead of being recreated.
- **Claude remains the native SDK.** Stable instructions extend the system prompt. The first `UserPromptSubmit` hook for each turn carries the current product context in `additionalContext`, including on resume. Host sends settings at initialization with the bundled engine. Explicit delivery settings take precedence. Owners of older external CLIs can select `mcpServersDelivery: "argv"` and `settingsDelivery: "argv"` when required. MCP receives the product schema including enums, bounds and nested constraints.
- **Codex uses native receipts and native controls.** Compaction may return an empty acknowledgement; completion comes from its correlated events. Early native requests are correlated before the start acknowledgement arrives.

The package does not replace global CLIs, migrate personal login state or provision remote sandboxes. Native installations and authentication remain explicit environment responsibilities. See [API](api.md).

## Media through the HTTP service

The service preserves attachment bytes and workspace paths for all nine runtimes. Codex, Claude, Pi and OpenClaw have native image input paths; ACP negotiates image/audio/resource input; Hermes uses native image/PDF/file attachment operations. Claude also accepts native PDF document blocks, and Codex accepts native audio items. HTTP fixtures verify bytes at these boundaries and image tool results; installed-consumer tests verify image submission and binary file read/write. Whether a model understands a given attachment depends on the configured provider and model.

See [common API](common-api.md) for native list/history/fork/delete, interaction helpers, settings and controls, and [quickstart](quickstart.md) for installation and readiness diagnostics.

### Antigravity process and tool transport

The service defaults to `agyProcessMode: "per-session"` and `agyToolTransport: "stdio"`.
For a local macOS runtime, set `agyProcessMode: "single"` and `agyToolTransport: "auto"`.
Only generated arguments change. Each permission variant owns its own process.
The logical binding includes the original arguments, cwd, tool definitions, environment
and external MCP configuration. The launch policy can change between service starts.

Auto selects built-in HTTP for a single Antigravity process with HTTP capability and
macOS socket inspection available. Other configurations use stdio. Explicit `http`
requires support. Host checks the loopback TCP tuple against the child PID on each new
connection. A wrapper must exec the CLI directly. Failed verification rejects the
request. Failure to obtain the catalogue stops the turn before prompting. Choose
`stdio` for a wrapper that launches a separate process. Setting only the process mode
back to `per-session` with `auto` restores the original launch and bridge.

Antigravity 1.5.32 records MCP configuration in its conversation database. Host supplies
no HTTP bearer credentials. The URL and route header are paired selectors, which
may persist and are insufficient for access. The native process is trusted to send
each session to its assigned route. Each tool call uses the active run's callbacks
and current product authorization. A crashed process invalidates its routes.
An interrupted call may already have produced effects. Inspect the outcome before
retrying. Host never replays such calls automatically.
