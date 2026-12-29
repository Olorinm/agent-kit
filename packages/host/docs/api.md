# Agent Host API (alpha)

The package targets Node.js 24+ and provides native adapters for all nine Kernels in the [support matrix](kernel-support.md). Native installations and authentication remain separate from the consuming product. The common turn/tool/event boundary is alpha; optional controls remain Kernel-specific. The first example below uses Codex.

For a source-free installation and personal task CLI, start with the [quickstart](quickstart.md). Shared interactions, settings, progress and native conversation operations are described in the [common API](common-api.md).

## Install and run the example

From a checkout of this repository:

```sh
npm ci
npm test
cd examples/file-editor
npm install
AGENT_HOST_CODEX=../../node_modules/.bin/codex npm start
```

Codex must already be authenticated. `AGENT_HOST_CODEX` selects an executable; it does not install or replace a global CLI. The editor owns one example `document.txt`, asks before editing it, supports Ctrl-C cancellation and saves native bindings for restart. The example links the package directory of this checkout; the package has not been published to the npm registry.

For an independently running HTTP process and a browser client, see [Standalone HTTP service](http-service.md). Both entry points use the same native adapters.

## Product integration

```ts
import { createAgent } from '@olorinm/agent-host/adapters';
import { FileBindingStore } from '@olorinm/agent-host';

const agent = createAgent({
  kernel: 'codex',
  options: {
    command: 'codex',
    bindings: new FileBindingStore('.local/bindings'),
  },
});
try {
  for await (const event of agent.run({
    sessionId: 'document-42',
    cwd: process.cwd(),
    instructions: 'Help the user edit their document.',
    context: 'Current document: ...',
    input: 'Suggest a shorter introduction.',
    thread: { sandbox: 'read-only', approvalPolicy: 'on-request' },
    signal: AbortSignal.timeout(120_000),
  })) {
    if (event.type === 'assistant.delta') process.stdout.write(event.text);
    if (event.type === 'turn.finished') console.log(event.outcome);
  }
} finally {
  await agent.close();
}
```

`instructions` are stable; `context` is the current product state, supplied on every turn. Antigravity receives the duty in its ACP session system prompt. Other ACP adapters track the accepted duty on the session binding and resend it after a change or confirmed compaction. A product can also supply native text/image/skill/mention input items. Native `thread` and `turn` options preserve controls such as model, effort, sandbox policy, output schema and collaboration mode without inventing equivalent features for other Kernels. Passing an option does not establish that it has been verified in every environment.

`createAgent({ kernel, options })` selects any of the nine adapters. TypeScript retains the selected adapter's native options and methods; existing direct imports still work. Hermes defaults to the canonical Gateway viewer via `hermes acp`.

## Tools and interactions

`tools` contains `name`, `description`, `inputSchema` and an `execute(input, context)` callback. Optional `namespace` uses Codex 0.162 native tool groups. Each execution receives the product session/run IDs, native thread/turn IDs, `callId` and an abort signal. Return `{ success, contentItems }`, using native `inputText` or `inputImage` content. The product validates tool arguments, checks business authorization and decides whether an operation needs approval. See the file editor's `edit_document` handler.

A product tool can also declare `outputSchema` and return `structuredContent` alongside `contentItems`. Keep a useful text or image fallback for clients that only consume content blocks. Codex negotiates structured results per invocation. Claude and ACP use MCP, which requires a JSON object for structured results. Pi retains product result details on `tool.finished` and supplies native content blocks to the model. A tool output schema is separate from a model's final-answer format.

`onRequest(request, context)` handles native interactions without losing their specific fields:

| Native request | Expected response |
| --- | --- |
| `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` | An allowed native `decision`, such as `accept`, `decline` or `cancel` |
| `item/permissions/requestApproval` | A granted `permissions` subset and optional scope |
| `item/tool/requestUserInput` | `{ answers: { questionId: { answers: ['...'] } } }` |
| `mcpServer/elicitation/request` | Native `action` and optional structured content |

Unhandled approvals are cancelled, questions receive no answers, and elicitations are declined. Cancellation signals pending handlers and releases the native request even if a UI callback never resolves. Tool handlers must obey the signal; stopping observation cannot undo an external effect already performed by a product tool.

For external token management or custom process discovery, supply `connect`, returning an initialized `CodexAppServerClient`. Its `fallbackRequest` routes connection-level requests. The default path uses Codex's own login and never copies credentials into the product workspace.

## Sessions, events and recovery

- `session.bound` reports whether the native thread resumed. When Codex tools change, the adapter updates a capable server or starts a new thread at the next idle turn. It never replays a transcript to imitate continuation.
- A storage fingerprint includes workspace and storage paths, endpoint or gateway. Instructions, permissions, tool definitions, credentials, proxies and executable search paths can change between turns. Incompatible storage returns `session_storage_changed`.
- `MemoryBindingStore` is the default. `FileBindingStore` persists only IDs and fingerprints, validates reads and atomically replaces each session file. Applications must enforce one writer per product session across processes. Corrupt bindings fail explicitly.
- `native.notification` preserves native events alongside final-text and product-tool events. Event projection never executes a tool. Repeated tool calls with the same call ID share one in-flight result within a turn; this is not a durable exactly-once guarantee across crashes.
- Each run emits one `turn.finished`, including errors. A completed answer is reported as `model.response`; failed or empty turns may have no answer. Terminal status is `completed`, `cancelled` or `failed`. Transport loss, request timeout or unconfirmed cancellation can set `outcomeUnknown`; do not automatically retry side effects.
- `agent.steer(sessionId, input)` targets an active native turn. `mode: 'compact'` resumes the binding and observes native compaction. These controls do not rebuild history in the Host.
- A failed connection is retired. Existing sibling turns can finish before that process is closed; new turns use a fresh connection.
- Returning early from the event iterator cancels its turn. Use `await agent.close()` during product shutdown.

## Validation

`npm test` exercises protocol fixtures: event ordering, restart bindings, explicit recovery failures, tool deduplication and errors, namespaces, permissions/questions, cancellation, compaction and sibling-turn isolation. `npm run test:package` installs an archive into a separate consumer directory and runs the editor's approve/reject/cancel and restart tests, plus a TypeScript consumer check.

A native probe uses real model access and is opt-in:

```sh
AGENT_HOST_NATIVE_PROBE=1 npm run test:package
```

With an existing native Codex login, it runs the installed editor and HTTP service against the real executable: a rejected edit leaves the document unchanged, an approved edit saves, and the conversation continues after restart. See the [support matrix](kernel-support.md) for what the tests do and do not establish.

## Choosing an adapter

All adapters accept a product `sessionId`, user `input`, stable `instructions`, current `context`, `tools`, `signal` and a binding store. Most need `cwd`; OpenClaw uses its configured native workspace. They yield the common events used by the editor. Adapter-specific native options and callbacks remain typed at their public subpath.

| Import | Construction / native prerequisite |
| --- | --- |
| `@olorinm/agent-host/codex` → `CodexAgent` | `command: 'codex'`; authenticated app-server executable |
| `@olorinm/agent-host/acp` → `AcpAgent` | `command: 'opencode'`, `'kimi'`, `'agy'` or `'dsh'`, default `args: ['acp']`; native credentials |
| `@olorinm/agent-host/claude` → `ClaudeAgent` | Bundled SDK engine; optional `command`, `env`, `native` SDK options |
| `@olorinm/agent-host/pi` → `PiAgent` | Optional Pi model, `cwd`, `agentDir`, and `sessionRoot`. Uses native Pi credentials and settings. |
| `@olorinm/agent-host/hermes` → `HermesGatewayAgent` | Official `hermes acp` executable/viewer, persistent native profile; shares canonical authority |
| `@olorinm/agent-host/openclaw` → `OpenClawAgent` | Authenticated Gateway `url` and `token` or `password`; optional product-tool plugin below |

Use `FileBindingStore` for adapter restart. A binding is a reference to native storage, not a backup of that storage. Keep the native profile/session directory too. Never treat `outcomeUnknown` as permission to replay a mutating operation. Products own argument validation and business authorization even when a Kernel validates the supplied JSON Schema.

The editor's `createEditor` accepts `kernel`, `command`, `args`, `env`, `model`, `adapterOptions`, `approve` and `ask`. Its terminal UI accepts `AGENT_HOST_KERNEL`, `AGENT_HOST_COMMAND`, `AGENT_HOST_MODEL` and an optional `AGENT_HOST_OPTIONS_FILE` JSON configuration with those same construction options. Keep credentials in native configuration or environment variables. Product context is sent on every turn; previous dialogue is left in native storage.

### ACP controls and questions

`AcpAgent.connect()` initializes the native process. `getCapabilities(client)` exposes what that process actually advertises; `getInitialization(client)` retains native identity/authentication metadata, `getOperationSupport(client)` reports effective supported paths, and `getSessionCommands(client, id)` retains native commands. Discovery respects owner-disabled resume. Native initialization and session notifications retain configuration details. Form elicitation is opt-in through `elicitation: { form: {} }`; return native `{ action: 'accept', content }`, `decline` or `cancel` from `onRequest`. Permissions use native option IDs. Model, effort and config requests are checked against native options. `compactOpenCodeAcp` and `compactKimi` retain the native summarization/command paths; arbitrary ACP does not imply universal compaction support.

The factory selects native compaction for OpenCode, Kimi and Antigravity. Direct `AcpAgent` callers can set `compaction: 'opencode' | 'kimi' | 'agy'`. Submit `mode: 'compact', input: ''` with the same session, instructions, workspace and tool definitions as ordinary turns. Compaction requires an existing binding and resumes it after a restart. Only Kimi accepts a custom reason through this control. OpenCode 2 uses its native ACP compaction event. Kimi reports asynchronous command completion.

Antigravity uses native `/compact`. Host reads the tail of `<gemini-dir>/<app-data-dir>/brain/<native-session-id>/.system_generated/logs/transcript.jsonl` and checks for a new command followed by a completed system checkpoint. The default root is `~/.gemini/antigravity-cli`. A checkpoint confirms that the CLI committed a new context. Summary quality remains the model's responsibility.

- Without a readable prior transcript, the explicit control fails before dispatch. A text command sent to an existing session can still execute. Missing evidence after dispatch gives `agy_compaction_not_confirmed` with `outcomeUnknown`. Avoid automatic retries.
- Antigravity can return `end_turn` for an executor failure. On a terminal executor warning, Host checks the matching local step in `conversations/<native-session-id>.db` read-only to distinguish errors from quoted model output. When step metadata is unavailable, the warning and absence of usage serve as the fallback. Raw ACP notifications remain available.
- These files belong to the CLI. Remote launchers, inaccessible profiles and changes to the native format can prevent verification.

### Claude native SDK

`ClaudeAgent` offers the common turn interface. `ClaudeQueryHost` is also exported for products that already project the complete native SDK event stream. It owns query cancellation and request lifetime; the product still owns event storage and domain projections. Native SDK options include hooks, effort, MCP, settings sources and budget. Permission callbacks use native `allow`/`deny`; `AskUserQuestion` requires its structured answers. The SDK's own bypass permission mode bypasses its permission callback; it does not bypass authorization inside a product tool.

### Pi coding-agent sessions

`PiAgent` uses the Pi coding-agent SDK, its model registry, settings, resource loader and native JSONL sessions. The default session directory is shared with the Pi CLI. Set `sessionRoot` to use a separate session directory. The Host binds each product session to its native Pi ID. Use `agent.sessions` for list, history and fork. Product tools run as SDK custom tools. Native events are available through `onNativeEvent`.

### Hermes canonical Gateway

Use `createAgent({ kernel: 'hermes', transport: 'acp', options })` or `new HermesGatewayAgent(options)`. The default command is `hermes acp`; install Hermes's `acp` and `mcp` extras in its native environment. Native authority discovery, durable admissions and approvals stay in Hermes. Closing the adapter detaches the viewer; it does not stop the authority.

The HTTP profile selects `transport: 'acp'` and uses a stable private tool-connection reference under its state directory. Embedded products can inject `toolBridgeProvider: new AcpHostToolBridgeServer('agent-host', 'AGENT_HOST_TOOL', { connectionDirectory })` from the ACP entry point. Injected providers are caller-owned and must be closed by the caller. Programmatic HTTP profiles exclude the provider instance from their configuration fingerprint; use `configurationRevision` when intentionally changing its behavior. Reuse the directory and installation paths across restart, and enforce one active writer per session. Native MCP descriptors stay unchanged while endpoint tokens rotate. Forks preserve that configuration identity; concurrent tool calls through the same frozen configuration fail explicitly.

The viewer negotiates model and session configuration with Hermes. The pinned release provides no confirmed delete, steering or compression receipt.

### OpenClaw product tools

Add the installed package’s `plugins/openclaw` directory to `plugins.load.paths` and enable the `agent-host` entry. If you maintain a plugin allowlist, append `agent-host` to it. For the OpenClaw agent used by Host, append `agent_host_call` to its `tools.alsoAllow` list to enable the optional tool alongside its existing tools.

The plugin declares one native `agent_host_call` tool and forwards the selected product action through a scoped loopback callback. The Gateway and product must be on the same machine. Remote Gateways can run native turns without product tools; this callback transport is not a remote sandbox bridge. Missing plugin or unavailable tools fails before submitting a turn.

Pass a fully qualified `provider/model` when choosing a model. Canonical session keys returned by the Gateway are saved. `compact(nativeSessionKey)` only succeeds when the native result confirms compaction. Native shell approvals and questions are not mapped to common callbacks in this adapter.

## Steering and command relays

Read `capabilities.steerReceipts` from `GET /v1/health`. When true, send `POST /v1/runs/{runId}/steer` with `input` and a stable `dispatchId`. A repeated ID requires the same payload. A direct Host can also take `workspaceAttachments` on a runtime that accepts steering images. Host links take text only. An older Host accepts `input` alone.

Query `GET /v1/runs/{runId}/steer-receipt?dispatchId=…` to obtain `status`. Values are `accepted`, `not-applied` and `unknown`. A timeout may precede a native acknowledgement. Keep the original dispatch ID.

A trusted service configuration can set `relayCommands` to an array of `{ "name": "example-client", "client": "./example.cjs" }` alongside `sessionRelayTools`. The client is a Node entry point relative to the configuration file or an absolute path. Its first argument is the command name. The Host creates wrappers in its own process tree and removes stale directories on startup. Register only names the product owns.
