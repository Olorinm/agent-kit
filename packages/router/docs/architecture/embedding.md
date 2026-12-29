# Embedding Agent Router

The package exports `@agent-router/server`. Products import that public entry point, never `src/` or `dist/`
implementation paths. The standalone Router (`src/service/main.ts`) uses the same `createRouter` factory.

```ts
import { createRouter, loadServiceConfig } from "@agent-router/server";

const router = createRouter(loadServiceConfig(), {
  connections: {},
  dependencies: { authenticate: async (token) => ownerIdOf(token) },
});
const server = router.app.listen(8790, "127.0.0.1");
server.on("upgrade", (req, socket, head) => { if (!router.upgrade(req, socket, head)) socket.destroy(); });
await router.start();
// On shutdown: stop accepting requests, then await router.close().
```

`createRouter(config, options)` returns `{ service, connections, app, upgrade, start, close }`. `app` is the Express
application with every route under `/_agent-router/v1`. `upgrade` handles the event socket of the web API and returns
`false` for any other upgrade request.

The package also exports `routerApiReference`, an array of `{ method, path, summary, body?, operator?, scope }` with
one entry for every route of `app` and for the event socket. `path` is the full Express path, `body` the JSON Schema of
the request body, `operator: true` marks a request a default service token may make, and `scope` (`read`, `chat`,
`approve`, `manage` or `owner`) classes the request; `routerRouteScope(method, path)` looks it up for a concrete
request path. A product that adds its own routes can merge its entries with this array to publish one API list.

## Configuration

`config` is a `ServiceConfig`: `serverName` (the account namespace of owner ids `@name:<serverName>`), `publicUrl`,
`stateDir`, and the optional `trustedProxies`, `edgeIdentity`, `blobStore` and `attachmentQuotaBytes`. The web API,
cards, control, groups, identities and attachments are always served; there are no switches for them.
`loadServiceConfig()` builds the same object from the operator environment variables listed in the
[README](../../README.md#run-standalone).

`connections` accepts a JSON file path or an object containing `mailServices`. Router does not load cloud providers or
create execution environments.

## Authentication

Owner requests are authenticated by the edge identity (`config.edgeIdentity`, a Cloudflare Access JWT) and, when the
product passes `dependencies.authenticate`, by bearer token. `authenticate(token)` resolves a token to an owner id in
the service's namespace or throws. Without it only the edge identity signs owners in. Trusted application code can call
`router.service.authenticateRequest(request)` for the same decision outside the Router routes.

`dependencies.authorizeOperator(principal, request)` decides the requests of a service token that the operator default
refuses; see [Letting a service token do more](../guides/managed-agents.md#letting-a-service-token-do-more).

## Agents and runtimes

`router.service` is the `ManagedService` (`src/service/managed.ts`): `create(owner, name)`, `agents(owner)`,
`owned(id, owner)`, `delete(owner, id)` and `runtime(id)`.

`service.runtime(id)` resolves to the agent's `AgentRuntime` (`src/agents/runtime.ts`):

| Member | Meaning |
| --- | --- |
| `store` | The agent's durable SQLite store |
| `work` | The agent's work queue |
| `extension` | The channel runtime built from the agent's configuration: `communication`, `sessions`, `observation`, `web`, `control`, `room`. It is `undefined` for an agent without a channel configuration, and `sessions` and `observation` exist only with a Host. |

The runtime holds a lease on the store, so a second process cannot open the same agent. See
[Native sessions](../guides/native-sessions.md) for `extension.sessions`: product-authored work, turns that answer the
owner, owner requests and the settlement feed.

Channels are per-agent connections (see the [connection guide](../guides/connections.md)). `router.start()` starts
them once and `router.close()` stops and drains them. The product needs no polling loop of its own.

## Host bindings

Trusted application code uses `router.connections` (`ConnectionConfiguration`) for atomic connection and Host edits:
`edit(owner, agentId, update)` and `replaceHost(owner, agentId, host)`. HTTP callers cannot supply Host endpoints or
local credential paths.

A Host configuration specifies a `runtimeId`, `instanceName`, `instructions`, and either `url` + `tokenFile` or a
product-owned opaque `binding`. For opaque bindings the product passes `hosts` to `createRouter`, a
`HostBindingProvider` with `assertReady`, `host` and `http` (and optionally `wake`). These resolve execution access
without exposing environment ids or providers to Router. `HttpAgentHost` and `ServiceHttp` implement the public Host
HTTP protocol. Bindings are execution identities: they must not silently target a replacement runtime or discard native
sessions.

Bindings that start with `link:` are Router's own: they name a [host link](../guides/host-links.md), a machine whose
Agent Host connects to Router by itself. Router resolves them through `router.hostLinks` and never asks the product's
provider about them.

`connections.withStoppedRuntime(owner, agentId, operation, rollback)` serializes runtime replacement, stops delivery
workers and refuses running or unknown runs before invoking a product lifecycle operation. Both successful and failed
operations rebuild the channel runtime through its factory. The product owns its operation journal, recovery and
readiness guard.

## Wakeups and reconciliation

`dependencies.onRuntimeChange({ owner, agentId, reason })` is an optional synchronous hint for
the embedding product. Schedule a read of durable state in the indicated scope. The reason is
`settlement` for a new settlement, `card` for an approval or question change, `terminal` for a
published turn, `binding` when a claim is associated with a run, or `native` when a Host's native
log may have changed. Notifications can overlap, arrive during a scan or be lost across a restart.
Always keep a periodic reconciliation pass. Callback failures have no effect on a durable outcome.

Router checks Host health for `capabilities.changeWait === 1`. It keeps one cancellable wait per
binding, including shared bindings, and reads authoritative records after a change. No capability
is required for the existing periodic worker. For tests, `dependencies.channelIntervals` accepts
positive integer `workerMs` and `dispatchMs`. Defaults are 1000 and 250 ms. A delivery retry,
card deadline or reconnect can require an earlier dispatch even when the test uses large values.

## Deletion

`service.delete(owner, agentId)` (also `DELETE /_agent-router/v1/agents/:agentId`) calls the `beforeDelete` dependency
first, while the agent still exists, so the product can destroy its execution environment; a failure there leaves the
agent untouched. Router then marks the agent `deleting`, stops its runtime, removes its Router state and finally calls
`afterDelete` for product state. Repeating the call finishes a deletion that stopped after the agent became `deleting`.

## Boundaries

Dependencies point from the product to Router, Host and Environment; none of these packages import the product. A
product and Router can share a process while keeping separate HTTP namespaces and state directories.
