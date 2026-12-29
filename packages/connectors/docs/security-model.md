# Security model

## Assumptions

The Agent is not trusted. It reads untrusted mail, invoices and documents, so prompt injection is expected.
Anything readable or callable from the Agent's environment — files, environment variables, network — must be
safe to hand to an attacker. Router and this service are trusted; the owner's paired device is the only
place where approval decisions are made.

## What the Agent holds

Only the MCP URL and a caller token: EdDSA JWT, `typ: agent-connectors.caller+jwt`, at most one hour,
claims `sub` (Agent ID), `owner`, `connections`. A stolen token allows, until expiry, what the Agent itself
can do: read through the listed connections of that owner and *request* writes. It cannot approve anything.

The optional signed `readOnly: true` claim restricts both discovery and execution to reads, including refusal of pre-approved writes. `ConnectorReadClient` keeps these short-lived tokens in the trusted product server and returns tool results to the Agent instead. The product remains responsible for owner/Agent assignment and conversation admission.

## Keys

| Key | Signs | Holder |
| --- | --- | --- |
| Caller key | caller tokens | Router (delivery path) |
| Authority key | service tokens, approval grants | Router's approval path only |
| KMS wrapping key | encrypts per-value data keys | Google Cloud KMS; never exported to the service |
| Data key | AES-256-GCM credentials and operation contents | fresh per value; briefly in service memory |
| Development sealing key | local development only | loopback-bound service; file mode 0600 |

Caller and authority key sets must differ; the service refuses to start otherwise. Token types are checked
explicitly, so a caller token is never accepted as a grant or service token, and vice versa.

## Writes

These steps apply to every call that needs the owner: writes by default, and any operation (reads included)
the owner set to `ask` (see [Operation policy](#operation-policy)).

1. The Agent calls a write tool. Arguments are validated once and canonicalized; that canonical JSON is what
   is stored, shown, approved and executed (it is never re-parsed). Tool schemas must convert to JSON Schema.
2. The service stores a pending operation and its digest:
   `sha256(canonical({v:1, id, owner, agentId, connectionId, tool, input}))`. Nothing has happened yet.
3. Router (service token) fetches the operation, including the connector-generated summary and arguments,
   and shows it on the owner's trusted device. Router must not use any summary supplied by the Agent.
   A summary is the whole operation: commands of the CLI-backed connectors show every argument, with control and
   invisible characters as escapes, and a write whose summary exceeds 3500 characters is refused
   (`approval_too_long_to_display`) instead of being shown in part. A command that repeats an option the CLI
   does not collect is refused (`feishu_flag_repeated`, `gws_flag_repeated`).
4. After the owner confirms, Router signs a grant: `sub` = owner, `op` = operation ID, `dig` = digest,
   `apv` = approving device, lifetime ≤ 10 minutes.
5. The service decrypts the payload (its associated data binds ID, owner, Agent, connection, tool and digest,
   so altering any stored column fails), recomputes the digest, and checks it and the owner against the grant.
   The connection must still belong to that owner, the operation must be pending and unexpired, and the grant
   ID unused. It then moves the operation to `executing` with compare-and-set and runs it once.

Outcomes: `completed`, `failed` (a known `ConnectorError`: no effect), `uncertain` (unexpected error, or crash
while executing: may have taken effect, never retried), `denied`, `expired` (default 15 minutes).

Pre-approval (`autoApprove`) applies only to write tools that declare `targets` — the arguments deciding where
a write lands — and each rule must pin all of them to exact values. Keep it to destinations the owner controls,
such as one table. Pre-approved writes are recorded like any other operation; if an identical one ended
`uncertain`, the next one goes to the owner instead of running.

## Operation policy

Each connector declares an operation catalog per connection (`Connector.operations`): groups, and operations with
`read`, `write` or `destructive` risk, upstream scopes and, where it exists, the narrowest scope to add. Connectors
without a catalog get two operations, `read` and `write`, matching tool risk. Every tool names the operations it
can perform; passthrough tools (gws, lark-cli, agent-browser) resolve the exact operation of each call before
anything runs: the Discovery method for gws, the domain for lark-cli, the command for agent-browser. Help
and schemas are outside the policy.

The owner's settings are stored per connection in the service database (`policies`), only where they differ
from the defaults (reads `allow`, everything else `ask`), and survive disconnect and reconnect; reset removes
them. They are managed with the service token only (`GET|PUT /v1/connections/:id/policy`,
`POST /v1/connections/:id/policy/reset`); an Agent's caller token cannot read or change them.

| Setting | Owner caller | Read-only caller |
| --- | --- | --- |
| `allow` | runs directly; a write is still recorded as an operation, and one whose identical predecessor ended `uncertain` goes to the owner | reads run; writes are never offered |
| `ask` | `approval_required`, also for reads; the grant flow above | refused with `connector_operation_requires_approval` (nobody can approve there) |
| `deny` | not listed, refused with `connector_operation_denied` | same |

A tool is listed while at least one of its operations is usable by the caller; descriptions say which operations
ask or are denied, but tool names and input schemas never change with the policy. Settings apply from the next
call. An approval is checked again: an operation denied after its request was shown is refused and marked `denied`.
A write named through a read tool is still refused by that tool (pointing to the write tool) unless it is denied.

An operation whose scopes the authorization lacks is reported `available: false, unavailableReason:
"scope_required"`; it is `grantable` where the connector supports incremental consent (`account.scopes`). Then
`POST /v1/connections/:id/connect` accepts `{ "scopes": [...] }`, limited to the catalog's grant scopes; Google
requests them with `include_granted_scopes`, and the current authorization keeps working until the new consent
completes. Operations a connector lists but does not offer are `not_supported` and cannot be set.

## At rest

- SQLite in a 0700 directory, file 0600, rollback journal (no separate WAL files with default modes).
- Credentials and operation payloads (arguments, summaries, results) are sealed with AES-256-GCM.
  The associated data binds each value to its connection or operation, so sealed values cannot be swapped.
- Logs must not contain arguments, results or tokens.
- OAuth state, PKCE verifiers, dynamic client registrations and refresh tokens use the same sealed credential
  store. Each authorization state expires after ten minutes and is consumed before token exchange. One process per
  state directory is required; per-connection queues serialize refresh-token rotation.
- Application credentials and Feishu CLI files use the encrypted `secretFiles` bundle in production.
  The CLI requires this store whenever KMS configuration references application or Feishu files.
  Local development without this store uses private files and provides no KMS protection for them.

## Production encryption

Use an explicit KMS configuration:

```json
{
  "encryption": {
    "provider": "google-cloud-kms",
    "keyName": "projects/example-project/locations/asia-east2/keyRings/example/cryptoKeys/connectors",
    "workloadIdentity": {
      "audience": "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/example-cluster/providers/k8s",
      "tokenFile": "/var/run/connector-identity/token"
    }
  },
  "secretFiles": {
    "file": "/data/application-files.envelope",
    "runtimeDirectory": "/run/connector-secrets"
  }
}
```

The token file is a Kubernetes projected ServiceAccount token, with the provider's allowed audience
and a short lifetime. Mount it only in the connector Pod. The SDK exchanges it at Google's STS;
there is no service-account private key, developer-login fallback, or metadata credential fallback.
Grant this exact workload `roles/cloudkms.cryptoKeyEncrypterDecrypter` on this key only.
Bind the identity provider to the cluster issuer and the connector's exact namespace and service account.
Agent service accounts must not match the provider condition or the key IAM binding.

Each sealed value gets a fresh 256-bit data key. AES-256-GCM encrypts the value locally; KMS encrypts
the data key with authenticated context. SQLite stores ciphertext and the wrapped data key together.
Only that random data key goes to KMS, not mail, tool arguments or results. The context binds the
service, envelope version, KMS key and credential/operation identity. CRC32C checks validate KMS transport
integrity. Data-key buffers are cleared after use; JavaScript and SDK internals may retain copies temporarily.

Startup performs an encrypt/decrypt check before listening. KMS failure never switches to a local key.
If persistence fails after a business write, the operation remains `uncertain` and is not replayed.
`development-file` is explicitly limited to `127.0.0.1` or `::1`.

KMS protects stolen disks, database copies and backups from an attacker without KMS access. It does
not protect plaintext from a compromised, currently authorized connector process. Network isolation,
restricted workload identity, least privilege and audit logging are still required. HTTPS protects
requests in transit, including requests passing through an HTTP CONNECT proxy.

Mount `secretFiles.runtimeDirectory` as Linux tmpfs, for example Kubernetes `emptyDir.medium: Memory`.
Production refuses a disk-backed directory. The bundle restores into a fresh 0700 subdirectory,
with files mode 0600. Connection `clientFile` and Feishu `directory` paths must be relative to that
bundle; absolute paths and parent traversal are rejected. Feishu `appSecretFile` is relative to its account
directory. The CLI rebinds the official CLI configuration to the fresh runtime directory on restart.

Import private application files once, from a trusted operator environment with the appropriate
KMS workload identity:

```sh
agent-connectors import-secret-files --config connectors.json --directory /private/account-files
```

The import refuses an existing bundle and does not delete its source. Handle the source separately;
do not place plaintext imports on production persistent volumes. Secrets are not accepted in command-line
arguments or returned by management APIs. In the bundle, for example, `google-oauth.json` matches
`settings.clientFile: "google-oauth.json"`; `feishu/credentials.json` matches `settings.directory: "feishu"`.

Official CLI operations, including authorization and refresh, are serialized and checkpoint the
encrypted bundle before returning. A failed checkpoint blocks further CLI operations until recovery;
a dispatched write remains uncertain. Snapshot paths reject symlinks and special files and have bounded
size and file count. Graceful shutdown removes the plaintext runtime directory. A crash may leave
runtime files in the Pod's memory volume until the Pod is removed; never mount that volume into an Agent.
Only one service process may use a persistent state directory/bundle.

For programmatic composition, use `SecretFiles` with `builtinConnectors`' `withSecretFiles` option and
its runtime directory as `baseDirectory`, then close the file store during shutdown. The generic `start`
API cannot enforce storage choices inside caller-supplied custom connectors.

This implementation covers connector OAuth state, operation payloads, application files and Feishu
CLI files when configured as above. It does not encrypt Mau/Router's own state. Deployment and real KMS
authorization tests are required separately from the repository's local tests.

## Cloudflare remote key wrapping

`encryption.provider: "cloudflare-worker-secrets"` uses the separate `cloudflare/src/key-vault.mjs` Worker to wrap 32-byte data keys. Configure a fixed HTTPS root `url`, a `keyId`, and a private `tokenFile` containing the caller token. The Worker requires matching `KEY_ID`, `WRAPPING_KEY` (32 random bytes in base64url), and `CALLER_TOKEN` secrets. Optional `LIMITER` uses the Workers rate-limit binding; it is not a global billing cap.

The master wrapping key resides in Worker Secrets. The connector sends only random data keys and their authenticated context, never OAuth tokens or mail. AES-256-GCM envelopes and the encrypted `secretFiles` bundle use the same bound envelope format as the KMS option, but this is **not non-exportable KMS**: a Cloudflare administrator or arbitrary Worker deployment can use/expose the key. An authorized connector process can unwrap data keys. Keep the Worker separate from the existing business read broker; never replace that broker with this entrypoint.

Requests require the private caller token, reject browser Origins, enforce exact key/context and bounded bodies, and do not follow redirects or automatically retry. Startup verifies wrapping and unwrapping. Production application files still require a private Linux tmpfs runtime directory. Keep the master key in independent recovery storage: replacing it without rewrapping existing data makes that data unreadable. Rotate the caller token separately. This option does not provision a Worker or Google application automatically.

## Managed connections

The built-in catalog advertises `managedKinds` on `GET /v1/connections`. A trusted application using a service token may `POST /v1/connections` with `owner`, `kind`, `configuration` and an optional `replace` connection ID. The application must authenticate the owner and derive that identity itself. Keep the service token out of browsers and partner processes. New connections use `owner_private`. A replacement must retain owner, kind and mailbox address or MCP endpoint. Enrollment stages credentials before atomically replacing the sealed configuration and credentials. Rotation and disconnect expire pending approvals. Removing a partner assignment should also call `POST /v1/connections/:id/revoke` with the owner and agent ID.

- `mail` takes `provider` (`gmail`, `netease`, `qq` or `custom`), `email` and `password`. Custom providers require `imap` and `smtp` with a host and port each. Connections require verified TLS, using mandatory STARTTLS for IMAP 143 and SMTP 587. Shared services require public DNS results. The transport dials a validated address with the original TLS server name. Reads use PEEK. In-memory MIME parsing is bounded at 128 MiB. Downloads return metadata and a one-time claim. A service caller redeems it through `POST /v1/files/claim` within two minutes for the original owner, agent and connection generation. Binary data stays out of model context. Draft, send, flag, move and archive are separate write operations.
- `remote` takes a label, a public HTTPS `endpoint` without user information, query or fragment, `auth` and `readOnlyTools`. Use `bearer` with a `token` or `oauth` with optional `authorizationOrigin` and `scopes`. The OAuth server must support dynamic client registration. Check the endpoint and every name in the read-only list carefully. Every other discovered tool is a write even if the server claims otherwise. Shared services validate public addresses at socket creation. The trusted personal bootstrap allows local networks and proxy DNS for mail and remote MCP. HTTPS still rejects redirects. Bearer enrollment verifies initialization and tool discovery before replacing credentials. Directory reads use local authorization snapshots. Treat server text, tool results and mail content as untrusted.

## Remote MCP tools

Only exact reviewed tool names are imported from GitHub and Notion. Input is validated against the discovered
schema without coercion. Upstream annotations cannot weaken the locally assigned risk. For those two providers, unknown tools are excluded. All providers exclude schemas that cannot be validated. Remote tools cannot be broadly auto-approved.

Pending operations retain an encrypted tool/account fingerprint. Schema or account changes invalidate execution.
Connect/disconnect deny pending operations. Credentials are bound to the configured owner, provider, endpoint, settings
and callback; changing that binding requires new authorization. Already dispatched writes may still complete.

The SDK handles OAuth/PKCE and MCP. Credential-bearing requests use a provider-specific origin allowlist and refuse
HTTP redirects. Provider errors are reduced to safe codes. The MCP transport does not automatically refresh and replay
business calls; tokens are refreshed beforehand, and any failure after a tool dispatch is conservatively uncertain.

## Google formal APIs

Google uses the official `google-auth-library` and product-specific `@googleapis/*` clients. Every tool has a local
schema, fixed SDK method, and explicit read/write risk. There is no generic URL, HTTP method, request-body passthrough
or Gmail `userId` argument. Account status verifies the OAuth token; product API availability is checked when used.

PKCE and token exchange use Google's SDK. Credentials use the `google-api-v1` binding. Refresh happens under the per-connection queue and persists before business
dispatch. Business SDK clients receive only the access token, never a refresh token; automatic transport retries and
auth-failure replay are disabled. The SDK transport retains multipart, proxy and download-size handling, with a
request interceptor that restricts HTTPS origins and refuses redirects. Any failure after a write dispatch remains
uncertain. Google tool definitions and account generations are included in the approval fingerprint.

## Browser (Cloudflare Browser Run)

The `browser` connector drives a remote Chromium on Cloudflare Browser Run with the official agent-browser CLI
(pinned), run by this service. The browser runs outside the Agent environment; the CLI and its daemon run here, as
this service's user, with a private home directory per connection (mode 0700), an explicit empty configuration file
and its local screencast disabled. The Cloudflare API token (Browser Rendering - Edit only) is read from a private
file and reaches the CLI only through `AGENT_BROWSER_CDP_HEADERS`; it is never an argument, never written to disk and
never returned. Session management and Live View use Browser Run's HTTP API from this service.

Site cookies and local storage are the connection's credential. After every command the connector saves them with
`agent-browser state save` into a private file, seals them and deletes the file; a new remote browser receives them
through `state load` the same way. They are never returned to callers.

The Agent passes agent-browser arguments, checked against an allowlist before anything runs:

- Allowed: `open`/`goto`/`navigate`, `back`, `forward`, `reload`, `tab` (list, new, close, switch), `snapshot`,
  `read` of the current page, `get` (except `cdp-url`), `is`, `find`, `wait` (selector, time, `--url`, `--load`,
  `--text`), `click`, `dblclick`, `fill`, `type`, `press`, `keydown`/`keyup`, `keyboard type|inserttext`, `hover`,
  `focus`, `check`, `uncheck`, `select`, `drag`, `scroll`, `scrollintoview`, `mouse`, `frame`, `dialog`,
  `set viewport|device|media|geo|offline`, `diff snapshot`, `screenshot`, `pdf`, `download`, `close`, `skills
  list|get` and `--help`/`--version`; each with its own reviewed flags. `upload` only through the write tool.
- Refused, because they export or replace credentials and session data: `cookies`, `storage`, `state`, `auth`.
- Refused, because page JavaScript can read `document.cookie`, local storage and authenticated responses:
  `eval`, `wait --fn`, `addinitscript`, `--init-script`, `--enable`.
- Refused, because they intercept or rewrite traffic: `network`, `set headers`, `set credentials`, `--headers`.
- Refused, because they select another browser, profile, file or configuration: `connect`, `close --all`,
  `session`, `profiles` and every global flag except `--json` (`--cdp`, `--cdp-headers`, `--profile`, `--state`,
  `--session`, `--restore`, `--namespace`, `--executable-path`, `--extension`, `--args`, `--proxy`, `--config`,
  `--download-path`, `--screenshot-dir`, `--allow-file-access`, `-p`, …).
- Refused, because they manage the installation or open other control channels: `install`, `upgrade`, `doctor`,
  `plugin`, `mcp`, `chat`, `dashboard`, `stream`, `inspect`, `batch` (it would bypass per-command checks), and
  debugging or recording commands.

Navigation URLs (`open`, `goto`, `navigate`, `tab new`) must be http(s) without embedded credentials. Loopback,
private, carrier-grade NAT, link-local, multicast and reserved addresses (IPv4 in any spelling; IPv6 including
unique-local, link-local, site-local, IPv4-mapped, NAT64 and 6to4 forms of a private IPv4), single-label hosts,
`.localhost`, `.internal`, `.local`, `.home.arpa` and cloud metadata names are refused before a browser is
attached; a trailing dot or upper case changes nothing. Address rules apply to address literals only, so a name
such as `fd.io` is an ordinary host. Names are not resolved by this service: the browser resolves them on
Cloudflare's network, so a public name that points at a private address is not detected here. A bare host gets
`https://` and the checked URL is what the CLI receives. Output paths (`screenshot`, `pdf`, `download`) are replaced by a file
in a private per-call directory; only the requested file name is kept, the files are returned and the directory is
deleted.

Next to agent-browser the connector keeps one minimal Chrome DevTools Protocol connection to the same Browser Run
session (`src/connectors/browser/cdp.ts`, Node's built-in WebSocket, the token only in its Authorization header). It
covers what agent-browser cannot do against a remote browser; it is not a second automation path:

- **Navigation guard.** Every document request in the browser is paused (`Fetch`, browser-wide, so new tabs and
  redirect hops are included) and failed with `BlockedByClient` when its URL is not http(s), carries credentials, or
  targets a loopback, private, link-local or `.internal` host. This applies to clicks, `click --new-tab`, form posts,
  script navigations and redirects, not only to URLs the Agent types. Commands do not run unless the guard is
  connected; a dropped connection is restored before the next command. Subresources (images, scripts, fetch/XHR) are
  not intercepted, matching the earlier connector. With [site permissions](#site-permissions) in force, top-level
  document requests are also held to the permitted sites.
- **Downloads.** Browser Run saves a download on its own machine and blocks reading it back, so agent-browser's
  `download` cannot deliver the file. For `download <element> <name>` agent-browser clicks the element while the
  guard, for that command only, also pauses document responses: an attachment (or any non-HTML document) is read as a
  stream (`Fetch.takeResponseBodyAsStream`, `IO.read` in 1 MiB chunks) that is abandoned once it passes the limit,
  whatever length the response declared; it is answered with an empty 204 so the page stays, and returned (links on
  any site, form posts, redirects checked hop by hop). Script-generated downloads (`blob:`/`data:` URLs) are read
  inside the page, through a small hook that keeps created blobs readable after the page revokes their URL, and the
  returned text is measured before it is decoded; the remote download is cancelled. At most 10 MB.
- **Structured handoff.** `Cloudflare.handoff` shows the Agent's instructions with Done/Failed buttons in the live
  view, on one line and with every link in them replaced by a marker; `handoff_status` reads `Cloudflare.getHandoffState` and the `Cloudflare.handoffComplete` outcome.

`upload` lets agent-browser select the file input and name the files, then a fixed page script places the approved
bytes into that input, because the remote browser cannot read this host's files. Page scripts are part of this
service; Agent input reaches them only as JSON values. The approval summary names the site first and each file
last on its own line, quoted and without control, bidirectional or zero-width characters.

### Site permissions

By default a new site opens directly. The owner can switch a browser connection to `ask`
(`PUT /v1/connections/:id/access` with `{ "webAccess": "ask" }`, service token only). Then a command runs only when
the site it opens (`open`, `goto`, `navigate`, `tab new <url>`), or otherwise the page it acts on, is

- on the connection's always-allowed list (`{ "allow": { "site": "example.com" } }`, removed with
  `{ "remove": { "site": "example.com" } }`), or
- allowed for the call's task (`{ "allow": { "site": "example.com", "task": "<id>" } }`). The product that admits
  the call passes `task` in the tool input; it names the conversation the permission belongs to and must never come
  from the Agent. A task permission lapses 24 hours after the task's last command.

Any other command fails with `browser_site_permission_required` and a detail of `site` and the whole `command` for
the product to put before the owner (`browser_site_command_too_long` when the command is too long to show whole).
A call without `task` (scheduled or delegated work that cannot ask the owner) reaches always-allowed sites only.
The CDP guard holds navigations the page starts (clicks, form posts, redirects, history, new tabs and pop-ups) to
the same sites: a top-level document request to another site is failed, and the command's output tells the Agent
to request it with `agent-browser open <url>`. `back`, `forward` and `tab` are not checked against the page they
leave; the next command is checked against the page they arrive at.

A site is the URL's host in lower case without a trailing dot or a leading `www.`, plus a non-default port. Matching
is exact: a subdomain is another site, because grouping by registrable domain needs the public suffix list.
`GET /v1/connections/:id/access` returns `{ "webAccess", "sites" }`. The setting and the always-allowed sites are
sealed with the connection's state and kept across disconnect; task permissions are not.

Not covered: frames and other sub-resources of a permitted page (images, scripts, fetch/XHR, WebSocket, beacons) can
still reach any public host, so a permitted page that is itself hostile, or that embeds the Agent's input in such a
request, can pass data on. Site permissions bound where the Agent can navigate and act, not what a permitted page
loads.

**Deliberate exception to "anything with an external effect is a write".** By product decision, matching how
comparable assistants behave, navigation, clicks, typing, `screenshot`, `pdf` and `download` run without approval,
so a click can submit a form or place an order on a site the owner is signed in to. Only `upload` (sending a file to
a site) is a write: the owner approves the exact files and origin, and execution refuses a page whose origin differs
from the approved `site`. Treat a browser connection as trusted with everything its stored sign-ins allow; do not
store sign-ins for banking, payment or accounts where an unattended click is unacceptable.

`handoff_start` returns a Live View URL of the current tab that grants control of the browser until it expires. It
is meant for the owner only, so a composer must deliver it to the owner directly, not to the model. The result also
carries `pageHost`, the host of the page the tab shows, and the Agent's `instructions` as written: a composer shows
the host so the owner knows which site asks for the sign-in, treats the instructions as untrusted text, and never
takes the link from them. The owner ends it
with Done or Failed; `handoff_cancel` revokes it by closing that tab.

agent-browser's npm package carries every platform's native binary (about 116 MB). A deployment image can
keep only its own platform's binary, marked executable (about 18 MB for linux-x64).

## HTTP

Requests carrying an `Origin` header are refused, as is an unexpected `Host` when `allowedHosts` is set.
Bind to a private interface, and allow only Router and Agent environments in the firewall.
The sole public browser entry point is the configured GET `/oauth/callback`, using a top-level redirect without
an `Origin` header. It requires a valid single-use state, returns no credentials, and sets no-store/no-referrer.
The reverse proxy must omit callback query strings from logs. All `/v1/connections` management routes require a
service token; a caller token cannot connect or disconnect an account.

## Not covered here

- Enforcing that the sandbox cannot read the caller token or reach other services: environment isolation
  (Host user separation, egress allow-list) belongs to Host and Environment.
- Which devices may approve which risk levels: Router policy.
- Rate limits and per-owner quotas: planned.


## Cloudflare trusted read deployment

`cloudflare/src/index.ts` is a separate, bounded read gateway. Mau authenticates with a
random caller credential; the gateway binds it to one configured Agent and owner. It
permits the official Feishu CLI's locally classified read commands. Arbitrary upstream
URLs and writes are refused. This deployment
does not expose the generic OAuth-management API or claim that new Google/Notion
accounts have been authorized.

Upstream credentials are Worker Secrets. A trusted connector container receives them
only for one command, writes the official clients' credential files to private tmpfs,
and removes those files afterwards. Agent containers cannot address this container or
read its environment. Its reusable snapshot contains programs only, created before
credential injection. Programs are rebuilt from the integrity-checked archive before
that snapshot expires. Read results have a size bound and redact common credential,
email and phone fields; that is not a guarantee that arbitrary business prose contains
no personal data. Apply upstream source grants as well.

The gateway admits at most 500 reads per UTC day and one concurrent read for its
principal. Logs contain operation kind, success and safe error codes; neither input,
result bodies nor credential values are logged. The generic connector service has
separate policies and is not covered by this deployment's quota.

Worker Secrets are managed encrypted storage, not a non-exportable KMS key. Trusted
runtime code can use the plaintext. Someone able to deploy arbitrary Worker code can
access its secrets. Protect Cloudflare administrators and deployment credentials;
restrict deployment roles and use MFA. Agent isolation does not protect against a
compromised Cloudflare administrator, upstream business server or Mau operator.

To revoke this route, rotate `CALLER_TOKEN` and Mau's private caller-token file during
maintenance. To revoke upstream access, replace `READ_CREDENTIALS` and revoke the old
upstream grant at its provider. Rotating only the caller credential does not revoke an
upstream token. Preserve unrelated monitor/service grants when doing so.
