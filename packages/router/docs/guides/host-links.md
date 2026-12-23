# Host links

An agent's Host normally has an address Router can call. A host link is for the other case: an Agent Host on a machine
without a public address connects to Router, keeps the connection open, and Router sends its Host requests through
it. The machine's side is described in the Host package (`docs/host-link.md`).

A linked Host accepts messages and can opt into receiving attachment bytes. The Host chooses where to store them.
The link refuses instructions, tools, native input items and tool output. Router cannot access workspace file
routes, manage native sessions or call the native extension.

## Flow

1. The owner creates a pairing code for one agent. It works once, for one hour, and replaces the agent's earlier
   unused code.
2. The machine exchanges the code for a device credential (`agent-host link --url <router> --code <code>`). Router
   stores a hash of the credential. An agent has one link: pairing again revokes the earlier machine.
3. The machine opens the link socket with that credential and stays connected.
4. The agent's Host configuration names the link as its binding: `host: { binding: "link:<linkId>", runtimeId }`.
   Router resolves `link:` bindings itself; the product's `HostBindingProvider` is not asked about them.

Step 4 is the product's: Router does not change an agent's Host configuration when a machine enrolls. An agent may
have no Host configuration before that.

## HTTP

| Route | Authentication | Purpose |
| --- | --- | --- |
| `POST /_agent-router/v1/host-links/pairing-codes` `{ agentId }` | Owner | `201 { agentId, code, expiresAt }`; `404 agent_not_found` |
| `GET /_agent-router/v1/host-links` | Owner | `{ data: HostLink[] }` |
| `DELETE /_agent-router/v1/host-links/:linkId` | Owner | `204`; `404 host_link_not_found` |
| `POST /_agent-router/v1/host-links/enroll` | Pairing code | `201 { linkId, agentId, credential }` |
| `GET /_agent-router/v1/host-links/socket` (WebSocket upgrade) | Device credential | The link |

```ts
interface HostLink {
  id: string; agentId: string; deviceName: string; platform: string;
  runtime: { id: string; kernel: string };   // the one runtime Router reaches
  online: boolean; createdAt: string;
  lastOnlineAt: string | null;               // last connect or disconnect; null before the first connection
}
```

Enrollment takes `{ code, deviceName, platform, runtime: { id, kernel } }` and no other credential. A wrong, used or
expired code answers `401 host_link_code_invalid`. Five wrong codes from one client address within an hour answer
`429 host_link_enroll_locked` for an hour, also for a correct code. The route allows 20 requests a minute per client
address. Client addresses follow `trustedProxies`; behind a reverse proxy that is not listed there, every machine
shares the proxy's address and its lockout.

The socket is opened with `Authorization: Bearer <credential>`; an unknown or revoked credential answers `401` to the
upgrade. A device credential (`ahl_...`) is never accepted as an owner token. A proxy in front of Router must pass enrollment, the socket upgrade and
the scoped file routes below to Router without requiring an owner login. Preserve the device Authorization header
and stream file bodies without buffering or transforming them.

## The link socket

JSON text frames are limited to 16 MiB. A `POST /v1/runs` request with attachments may use up to
44,000,000 bytes, including base64 and JSON overhead.

| From | Frame |
| --- | --- |
| Router | `{ "type": "hello", "linkId", "agentId", "heartbeatMs" }` once, after the upgrade |
| Router | `{ "type": "request", "id", "method": "GET" \| "POST", "path", "body"? }` |
| Host | `{ "type": "response", "id", "status", "body" }` |

`path` and `body` are those of the Host's HTTP v1 contract, and `status` and `body` are what that request returns.
Router pings every `heartbeatMs` (20 seconds) and closes a connection that did not answer the previous ping. A request
without a response within 30 seconds fails with `504 host_link_timeout`.

One connection per link: a newer connection replaces the older one, which is closed with code `4001`. Revocation closes
with `4003`, a Router shutdown with `1012`.

## In a product

`createRouter(...)` returns `hostLinks` (also `router.service.hostLinks`), a `HostLinks`:

```ts
hostLinks.createCode(owner: string, agentId: string): { code: string; expiresAt: string }
hostLinks.list(owner: string): HostLink[]
hostLinks.get(agentId: string): HostLink | undefined
hostLinks.online(agentId: string): boolean
hostLinks.revoke(owner: string, linkId: string): void            // 404 host_link_not_found
hostLinks.remove(agentId: string): void                          // Router calls this when it deletes an agent
hostLinks.subscribe(listener: (event: HostLinkEvent) => unknown): () => void
// HostBindingProvider, for bindings "link:<linkId>":
hostLinks.assertReady(agentId: string, binding: string): void    // 404 host_link_not_found, 503 host_offline
hostLinks.host(agentId: string, binding: string): HostPort
hostLinks.http(agentId: string, binding: string): HostTransport
HostLinks.binding(linkId: string): string                        // "link:<linkId>"
HostLinks.isBinding(binding: string): boolean

interface HostLinkEvent {
  type: "enrolled" | "online" | "offline" | "revoked";
  owner: string; link: HostLink; binding: string;
}
```

A listener may return a promise; its errors are ignored. `revoked` is also sent for the earlier link when an agent is
paired again and when its agent is deleted. A typical product writes the Host configuration when a machine enrolls:

```ts
router.hostLinks.subscribe((event) => {
  if (event.type !== "enrolled") return;
  const host = { binding: event.binding, runtimeId: event.link.runtime.id, instanceName: "channel-host", instructions: "" };
  return router.connections.edit(event.owner, event.link.agentId, (config) => { config.host = host; });
});
```

A new pairing has a new `linkId`, so a new binding. An agent that already has runs with another Host needs
`connections.replaceHost(owner, agentId, host)`, which starts fresh execution sessions.

## Offline machines and lost connections

- While the machine is not connected, the agent's worker claims nothing. Work stays `submitted` in the queue and the
  worker's status reports `host_offline`. It is delivered when the machine connects.
- A submission that could not be handed to the socket returns to the queue.
- A turn that is running when the connection drops keeps running on the machine. After the reconnect Router reads it
  again by its run id.
- A submission whose answer was lost becomes `unknown`, as with any Host. After the reconnect Router looks it up by
  its `requestKey` and binds the run if the Host has it. It is never sent a second time. If the Host does not have
  it, the turn stays `unknown` until the owner closes it.
- Managed file deliveries require `capabilities.streamFiles: true` on the current connection. If the runtime
  lacks this capability, file delivery fails. A managed link never falls back to inline bytes.
- Input that no person wrote (delegated or scheduled work) reaches a linked Host as the text of its JSON object
  (`{ from, message }`), never as a native tool output.
- `context` of a linked run is `{ agentId, conversationId, source }`, where `source` names the channel sender or the
  admission that produced the input.

## Managed file transfers

Set `ServiceDependencies.linkFilePolicy` for the product. It receives `{ owner, agentId, id }` where `id` is the
device link ID. Authorize each direction by the stable agent ID. Return `{ revision, send, receive, check }`.
Both directions default to disabled. Change the revision whenever permissions or scanning rules change.
`send` means Router to linked Host. `receive` means linked Host to Router. The regular message guard still runs.

The async `check({ direction, phase, files })` must return `"allow"` or throw. Each snapshot includes a temporary
local `path` valid only during the callback. Inspect actual contents and apply a bounded timeout. Reject unknown
formats. Router checks outgoing files at preflight and again before dispatch, and each incoming file after
digest verification before admission. Never put paths, credentials or grant IDs in prompts or application logs.

The run contains `linkFiles: { send, receive, inputs, upload? }`. Each input includes `grantId`, `attachmentId`,
`name`, `contentType`, `size` and `sha256`. Use the configured Router base URL ending in `/_agent-router/v1`
and the same Bearer device credential as the socket. Keep the connection online. Reject redirects.

- `GET /host-links/files/<grantId>` streams raw bytes with `Content-Length` and `X-Sha256`. Verify both.
- `PUT /host-links/files/<upload>` sends one raw file. Supply `Content-Length`, a bare MIME `Content-Type`,
  `X-Sha256` (64 lowercase hex digits), `X-File-Name` (URI-component encoded basename) and `X-File-Index`
  (zero based). Use a fixed length and no compression. Expect HTTP 201, `{ ok: true, sha256 }` and
  `X-Attachment-Id`. Verify the digest before collecting that ID. Upload sequentially and restart a corrected
  batch at index zero. A successful replacement discards the previous suffix from the pending result.
- Call `turn.publishOutputs(ids)` once with the ordered IDs before completing the turn. Router verifies the
  exact batch against the link, request, session and completed run. Only then are files bound to the final event.

Each direction supports 16 files, 256 MiB per file and 512 MiB in total per message. Grants expire after one
hour and can be invalidated earlier by revocation, cancellation, completion or a policy change. Keep the adapter
and device credential on the trusted side of any relay. A relay needs only file metadata and the raw stream.

## Verification

`npm test` covers pairing, the socket, the routes and the worker against a scripted machine. For both packages
together, install separate Router and Host tarballs into an empty consumer directory, then run:

```sh
node scripts/verify-host-link.mjs /absolute/path/to/consumer
```

It imports only the installed packages' public exports and runs a Router and an Agent Host in one process, joined
only by a host link: pairing over HTTP, work queued while the machine is offline, the outbound connection, a turn with
its events, an approval answered from Router, the operations a link refuses, a Router restart in the middle of a turn
that completes once, and revocation. The runtime is a scripted fixture: this is protocol evidence, not a live-model
check.
