# Common usage with native details preserved

Codex now exposes native metadata, turn/item pages, rename, archive/unarchive
and explicit session adoption. `agent.sessions.history()` uses the native page
contract and accepts `cursor`, `limit`, `sortDirection` and `itemsView`. Native
snapshots do not require the thread to be idle. Codex can fork an active source;
without an explicit boundary it excludes the current unfinished turn. The target
and other mutations retain per-session locking. `agent.adoptSession(nativeId, requestConfiguration)` is an explicit
owner action, not automatic discovery or transcript import.

The embedded `agent.connect()` retains complete native JSON-RPC requests,
notifications, error code/data and server requests. Register `options.onClient`
to subscribe before initialization. `CodexAppServerClient.attach(transport)` and
`connectCodexTransport(endpoint)` support externally owned transports; close
disconnects without shutting down the native server. Complete owner-selected
handshake fields can be supplied through `options.initialization`.

For process-separated consumers, `AgentHostClient.nativeRequest`,
`nativeEvents`, `nativeRequests` and `resolveNativeRequest` provide the same
extension when enabled by the service owner. See
[the HTTP contract](http-service.md#codex-native-management-and-extensions).
Keep product authorization outside these administrative native APIs; successful
transport coverage does not imply account, platform or model availability.

Use `createAgent({kernel, options})` for a typed embedded adapter. Use `createNativeRuntime(profile, stateDirectory)` to embed the same runtime composition used by the HTTP service, including profile settings and attachment routing. Use `AgentHostClient` for another process or a browser. All three retain native execution and durable identity.

## Deferred Codex history

Use `agent.sessions` or `client.nativeSessions(runtimeId)` with a bound Host session ID.
History defaults to full turns. To load lighter pages, use the experimental
[Codex app-server methods](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md).

```ts
const turns = await sessions.history(sessionId, { deferImages: true })
const page = await sessions.items(sessionId, {
  turnId, deferImages: true,
  deferOutput: { commandExecution: true, mcpToolCall: true },
})

// On demand, pass the imageRef unchanged or fetch specific saved items.
const image = await sessions.readImage(sessionId, imageRef)
const saved = await sessions.items(sessionId, { turnId, itemIds: [itemId] })
```

- `deferImages: true` selects turn summaries when `itemsView` is omitted. It also works on item pages and targeted item reads. Handle inline data too. Older servers and some storage backends can leave images inline. Input images return `url` and generated images return `result`.
- Use `deferOutput` for one turn. Look for `outputDeferred` on the entry. Omit that option to retrieve the stored output, which may itself be a bounded preview. Targeted reads accept 1–100 item IDs in one turn, with no pagination or sort options. Codex returns stored order.
- For live MCP Tasks, `item/mcpToolCall/progress` also emits `native.tool` with phase `updated`. Merge by thread, turn and call ID. The short message is in `summary` and the original payload remains in `native`. Delivery depends on the native client and server negotiating Tasks.

## Approvals, questions and progress

```ts
import { createAgent } from '@olorinm/agent-host/adapters';
import type { InteractionHandler } from '@olorinm/agent-host/interactions';

const onInteraction: InteractionHandler = async (request, context) => {
  context.signal.throwIfAborted();
  // Display request.title, choices/questions/schema/permissions/url in your UI.
  // Your UI returns an exact choice ID, answers keyed by question ID,
  // an elicitation action, or an explicit native response.
  return { action: 'cancel' }; // Safe example; replace with your UI's decision.
};
const agent = createAgent({ kernel: 'codex' });
try {
  for await (const event of agent.run({
    sessionId: 'document-1', cwd: process.cwd(),
    instructions: 'Help edit the document.', input: 'Suggest a title.',
    onInteraction,
  })) {
    if (event.type === 'assistant.delta') process.stdout.write(event.text);
    if (event.type === 'usage') console.log(event.scope, event.inputTokens);
  }
} finally { await agent.close(); }
```

For HTTP, pass the same `onInteraction` to `task.wait({onInteraction})`. No per-Kernel constructor or response-format switch is needed for ordinary interactions. The terminal CLI and browser editor both use these helpers.

| Request kind | Product reply | Preserved detail |
| --- | --- | --- |
| `approval` | `{choice: exactChoiceId}` or `{action:'cancel'}` | Native choices and once/turn/session/always scope; Codex permission grants include the requested permission object. |
| `questions` | `{answers:{questionId:'value'}}` (arrays for multiple answers) | Question IDs, choices, descriptions, multiple-answer and secret hints. |
| `form` | `{action:'accept',content:{...}}`, decline or cancel | Native JSON Schema and structured content. |
| `url` | Accept only after completion, or cancel | Native URL and message; Host does not open it or infer completion. |
| `native` | `{native: nativeResponse}` | Original method and parameters when no faithful common representation exists. |

Every request includes `native`. `onRequest` remains available for direct native replies. If both handlers exist, recognized requests use `onInteraction`, and unknown requests use `onRequest`. Complex Codex rule amendments can use an explicit native answer. A missing or cancelled handler never becomes approval. A handler that throws `InteractionUnanswered` says that nobody answered in time: the kernel is told so in its own terms and its turn goes on ([how each kernel is told](host-link.md#approvals-that-wait-for-a-person)). Native permissions and product business authorization are separate decisions.

Pi's callback is the native `beforeTool` policy hook; HTTP owners enable it with `toolApproval: true`. This is not a claim that Pi implements a built-in permission dialog. OpenClaw native command approvals are correlated to the active session/run and require Gateway approval scope. Enable `questionInput: true` on the Gateway connection to handle ordinary text and choice questions. Send the option’s `value` when present. Host cancels secret and resource inputs before they reach a product callback.

Common progress adds `reasoning.delta`, `usage` and `native.tool` alongside lifecycle, text and product-tool events. Original `native.notification` payloads are also emitted. `usage.scope` distinguishes response, turn, session and unspecified native accounting; do not sum cumulative session counts. Missing fields stay missing. Reasoning events contain only information the native Kernel emits; no hidden reasoning is reconstructed. Product tool events and native tool events remain distinguishable.

### Diagnostics

A `native.notification` with method `host/diagnostic` carries a bounded summary. Read `params.category` (`mcp`, `plugin`, `auth`, or `runtime`). Older Hosts provide only this field. New summaries include `code`, allowlisted `source`, UTC observation `timestamp`, and an optional `server`. Structured failures use a stable digest label for private service names. No stderr text, arguments or error messages are copied into the summary.

Stderr hints (`warning`, `error`, `timeout`, `method_not_found`) belong in execution details. They do not establish a failed operation. Codex startup and tool failure notifications also produce `mcp_startup_failed` and `mcp_call_failed` respectively. Use the original startup state by thread, environment and service to clear a startup alert after recovery. A later ready state does not undo a failed tool call.

## Native conversations

```ts
await agent.sessions.list({ cwd: process.cwd(), limit: 50 });
await agent.sessions.history('document-1', { cwd: process.cwd() });
await agent.sessions.fork('document-1', 'document-1-copy', { cwd: process.cwd() });
await agent.sessions.delete('document-1-copy', { cwd: process.cwd() });
await agent.sessions.bindings();
```

HTTP equivalents are under `client.nativeSessions(runtimeId)`. `fork(source,target,entryId?)` and `history(hostSessionId)` take Host IDs for known bindings. `list()` returns native sessions, including ones that may not be bound to a Host session. `bindings()` explicitly lists Host-to-native references. Neither is confused with `client.sessions()` and the Host's run log.

`SessionPage` has `source:'native'`, raw `items`, optional `native` metadata and optional `cursor`. The native shapes differ: Codex turns, Claude SDK messages, Pi JSONL session entries, ACP replay updates or server messages, Hermes display transcript, and OpenClaw chat history. Pagination is native-specific; use a returned cursor, not an invented offset. `limit` is a native hint where the operation supports it; some native history APIs return the full transcript.

- OpenClaw fork requires a native user-message `entryId`, obtainable from transcript metadata (`__openclaw.id` in the tested Gateway). Other adapters default to a full current fork. Codex/Claude/Pi also accept their supported native cut-point IDs.
- ACP list/fork/delete depend on the actual handshake. OpenCode 2 and Kimi use negotiated ACP operations; history uses a separate native `session/load` reader. Replay never enters the current model turn.
- Hermes reads session history through the canonical ACP gateway when the gateway advertises loading or resumption.
- Codex, Claude and Pi implement `read(id)` and `rename(id, name)`. Codex also offers `metadata(id, { turnId, limit, cursor })` for paginated turn metadata. Check `page.native.unavailableTurnIds` and follow the cursor even when the page has no items.
- Codex and Claude support `archive(id)` and `archive(id, false)` in the embedded API. The HTTP client exposes `archive(id)` and `unarchive(id)`. Claude archives local transcripts only. Other SDK helpers use the configured home or session store. Stores without native deletion support fail explicitly.
- Pi’s coding-agent SDK has no public native session deletion method. A failed/unsupported delete leaves the Host binding intact.

Operations that mutate a conversation are serialized with active turns in the same adapter/service. The application remains responsible for one owner of native storage across independent processes. Native deletion happens before binding removal. HTTP keeps a tombstone so reuse of a deleted Host ID cannot silently create a new conversation. A fork uses native storage, never a Host replay of old dialogue.

Custom `BindingStore` implementations must round-trip the complete `SessionBinding`, including optional `configurationSessionId`. Native forks inherit this configuration identity while receiving their own native storage ID. This lets OpenClaw continue a fork after restart without treating the new Host ID as a configuration change; genuine instruction/tool/profile changes still fail validation.

## Settings and native extensions

The service owner chooses exactly which values callers may select:

```ts
const profile = {
  id: 'work', kernel: 'codex' as const, cwd: process.cwd(),
  allowedSettings: {
    effort: { values: ['low', 'high'], description: 'Reasoning effort' },
  },
};
// createNativeRuntime(profile, '.agent-host') in your host.
// From a connected client:
const task = await client.session({
  runtimeId: 'work', sessionId: 'doc-1', settings: { effort: 'high' },
}).run('Review this change');
```

The runtime description returns `allowedSettings`. Unknown keys, unexposed values, commands, environments and permission-policy overrides are rejected before creating a task or saving attachments. These choices are native options, not invented equivalent behavior across models. Native setting validation remains authoritative. Hermes exposes reasoning and service tier through its negotiated ACP settings.

Runtime discovery returns the native model menu in `modelCatalog`. Host checks selected model IDs against this catalog on every run. Use `limits.model` and `limits.effort` to narrow the choices available to callers.

With the menu come the reasoning levels the harness states for each model. Discovery returns `modelOptions` (`{id, displayName?, efforts?, defaultEffort?}`) and `effortSetting`, the key of `settings` that takes a level on this harness: `effort` for Codex, Claude and the ACP harnesses, `thinkingLevel` for Pi, `reasoningEffort` for Hermes, `thinking` for OpenClaw. `efforts` is in the harness's own words. It is left out when the harness states nothing for the model, and a level is then passed on for the harness to answer; an empty list is its statement that the model has none. A level outside a stated list is refused before a run is admitted. `allowedSettings` for that key is not consulted on such a runtime.

| Harness | Where a model's levels come from |
| --- | --- |
| Codex | `supportedReasoningEfforts` of each `model/list` row |
| Claude | `supportedEffortLevels` of each model the SDK lists |
| OpenCode, Kimi Code, Antigravity, DSH | The session's `thought_level` option while the model is selected. Host selects each model once on a session that carries no prompt, and puts the first selection back |
| Pi | `getSupportedThinkingLevels` of the model in its catalog |
| OpenClaw | `thinkingLevels` of each `models.list` row |
| Hermes | Its gateway lists none. A model takes every word of Hermes's own ladder unless its catalog says it does not reason, and Hermes sends the nearest level the provider has |

`limits: {"model": [...], "effort": [...]}` on a runtime is a person's own narrowing of that menu. A model or level is offered when the harness offers it and the list names it; a list never adds one.

Selectable keys: Codex `model`, `effort`, `serviceTier`, `outputSchema`; Claude `model`, `effort`, `fastMode`, `thinking`, `maxTurns`, `maxBudgetUsd`, `outputFormat`; Pi `model`, `thinkingLevel`; ACP `model`, `effort`, `config`; Hermes canonical ACP `model`, `reasoningEffort`, `fastMode`, `config`; OpenClaw `model`, `thinking`, `fastMode`. Model IDs and allowed values are selected by the owner based on the native installation. Host does not guarantee provider access from a model name.

For generation speed, configure `allowedSettings.serviceTier.values` (for example `["default", "priority", "ultrafast"]` for Codex) or `allowedSettings.fastMode.values` (booleans for Claude, native tier strings for Hermes, booleans plus `"auto"` and `"ultrafast"` for OpenClaw). Discovery returns `speedSetting` and each model's available `speeds` and optional `defaultSpeed`. Offer only reported values. Send the selected value under `settings[speedSetting]` on each subsequent turn, including resumed conversations. Changing the speed does not interrupt an active turn. The provider controls access and may charge more for faster generation.

Trusted programmatic `runOptions` retain Codex thread/turn/beforeTurn; Claude SDK options; Pi extensions, thinking level, model/tool/event hooks; ACP configuration, MCP servers, directories and beforeTurn; and Hermes/OpenClaw beforeTurn. Executable hooks belong to the service owner and are never deserialized from HTTP. Native adapter construction options remain available under `options`.

## Controls

HTTP `task.steer(text)` targets active native turns in Codex, Claude, Pi, OpenCode, Antigravity and OpenClaw. Native scheduling still applies. OpenClaw uses `chat.send` with `queueMode: "steer"` while Host continues to observe the original run.

`client.session(...).compact()` requires a native completion receipt from Codex, Claude, Pi, OpenCode, Kimi, Antigravity or OpenClaw. Pi can explicitly finish with `compacted:false` when there is nothing to compact. A Kimi summary can grow. Antigravity requires [local checkpoint verification](api.md#acp-controls-and-questions). Hermes and DeepSeek Harness lack a confirmed completion path.

See [kernel support](kernel-support.md) for tested versions, what the tests establish and upgrade boundaries.

## Follow-up delivery

The HTTP [steering contract](api.md#steering-and-command-relays) adds optional dispatch IDs and a separate receipt query. Check the health capability before sending a dispatch ID. Claude confirms the UUID on a native response. If no consumption evidence exists, the receipt remains unknown. The same reference describes `relayCommands` and the product-provided client interface.
