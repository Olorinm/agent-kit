# Agent Environment

[English](README.md) | [简体中文](README.zh-CN.md)

Create and manage execution environments for any agent, through one TypeScript API and CLI.

The package ships three providers. **Cloudflare** is backed by an operator gateway over Cloudflare's
native Durable Object Container API; the gateway source is in [cloudflare/](cloudflare/README.md),
together with independent encrypted recovery backups. **Docker** runs environments as containers on
your own machine, for trying things out without a cloud account; see [Docker (local)](#docker-local).
**Native** runs each environment on this machine directly, without a container: the provider starts
a workload command; see [Native (local processes)](#native-local-processes).

```text
Your product
        │ choose provider + template; persist the environment ref
Agent Environment
        ├── Cloudflare gateway (cloudflare/)
        │           └── container with your tools and agent runtime
        ├── local Docker daemon
        │           └── container with your tools and agent runtime
        └── this machine, directly
                    └── your workload command, as your user
```

## What it does

- Create, inspect, list, resume, pause, extend lifetime, and destroy environments.
- Execute argv commands with streaming stdout/stderr, observed exit status, and cancellation.
- Read and write exact file bytes; recursively list files.
- Return an authenticated HTTP endpoint for a port inside the environment.

Choose the image, CPU, memory and disk in the gateway **template**. Choose Codex, Pi, Claude Code, or another runtime in that image or in your own bootstrap command. This module does not choose an agent kernel.

This is a library and operator CLI. Product login, ownership checks, quotas, durable agent bindings and scheduling belong to the caller. [Mau](https://github.com/Olorinm/mau) is one such caller; see [integration.md](docs/integration.md).

## Try it

Requires Node.js 24+ and a deployed [Cloudflare gateway](cloudflare/README.md), or a local Docker daemon for the [Docker provider](#docker-local).

```sh
npm ci
npm run build
node dist/cli.js --help
```

Copy [the example configuration](examples/providers.json) outside the repository, replace its gateway URL and key-file path, and restrict the key file to mode `0600`. The key is the gateway's control credential, not a Cloudflare account token.

```sh
node dist/cli.js create --config /secure/providers.json --provider cloudflare --template node24 --seconds 600
# Save the returned {"provider":"cloudflare","id":"..."} in your agent binding.
node dist/cli.js exec --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID -- node --version
node dist/cli.js pause --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
node dist/cli.js resume --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
node dist/cli.js destroy --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
```

For use from another project, install the archive from a GitHub Release (or run `npm pack` and install the resulting tarball); the package is not published to npm.

```ts
import { loadConfiguration } from '@olorinm/agent-environment';

const environments = await loadConfiguration('/secure/providers.json');
const ref = await environments.create('cloudflare', { template: 'node24', timeoutSeconds: 600 });
// Persist ref before running any work. Resolve its owner in your product first.
const provider = environments.provider(ref.provider);
for await (const chunk of provider.exec(ref.id, ['node', '--version'], {
  onExit: result => console.log('exit', result.exitCode),
})) process.stdout.write(chunk.text);
```

## Docker (local)

Kind `docker` runs each environment as a container on the local Docker daemon, through the `docker` command. It lets
you run a product that uses this package on your own machine, with no Cloudflare account and no key file:

```json
{ "providers": [{ "id": "local", "kind": "docker" }] }
```

```sh
node dist/cli.js create --config providers.json --provider local --template node24
```

Optional fields: `dockerPath` (default `docker`), `maxEnvironments` (default 3, stopped environments included) and
`ports` (default `[37420]`).

**It is for trying things out on a machine you own, not for production:**

- **No egress restrictions.** The local provider ignores `modelAccounts`. A local environment
  reaches the whole internet and whatever your machine's network reaches.
- **No isolation beyond Docker's.** Commands run as root inside the container, without CPU or memory limits. Anyone
  who can use the Docker daemon can enter an environment. Values passed as `env` are `docker` arguments: other local
  users can see them in the process list, and `docker inspect` shows those given to `create`.
- **No lifetime.** `capabilities.automaticPause` is `false`: `timeoutSeconds`, `onTimeout` and `setTimeout()` are
  checked and not enforced. An environment runs until it is paused or destroyed.
- No backups and no snapshot recovery.

Everything else follows the Cloudflare gateway, so a caller needs no changes:

- Template `node24` is built on first use from `node:24-trixie-slim` and tagged `agent-environment-node24:<hash>`:
  Debian trixie with Node 24, commands and file transfers as root, and `user` (uid 1001, `/home/user`) for the agent
  runtime. The container waits for `/opt/agent-environment/start.sh` and runs it, so
  [the gateway's start script](cloudflare/examples/start-host.sh) works unchanged.
- `pause()` stops the container and returns when it has stopped. Files are kept, processes are not. `resume()` starts
  it again, which runs the start script again. A container that stopped for another reason (a daemon restart, a
  reboot, a start script that exited) also reads as `paused` and can be resumed.
- `httpEndpoint()` returns `http://127.0.0.1:<port>` with no headers. Only the ports in `ports` are published, on the
  loopback interface. Docker picks the host port at every start: ask again after a resume.
- A command that times out or is cancelled is killed in the container together with its descendants, and reported as
  uncertain. While a command or file transfer is in flight, the same process refuses `pause`, `resume` and `destroy`
  with `environment_busy`.

`AGENT_ENVIRONMENT_DOCKER_TEST=1 npm test` adds a test of the whole lifecycle against the local daemon.

## Native (local processes)

Kind `native` runs each environment as one command on this machine, in a directory of its own, without a container.
It is for a product that wants the machine's own programs: the workload has the files, credentials and network of
the user who runs the provider, and nothing separates it from them.

```json
{ "providers": [{ "id": "here", "kind": "native", "root": "environments",
  "command": ["node", "/opt/workload/dist/cli.js", "serve", "--config", "host.json", "--port", "{port}"] }] }
```

```sh
node dist/cli.js create --config providers.json --provider here --template native
```

`root` is the private directory that holds one directory per environment, resolved against the configuration file.
Every environment's workload is that `command`, with `{port}` replaced by a free loopback port chosen at each start;
`httpEndpoint()` answers with it. Optional: `ports` (default `[37420]`, the only accepted targets) and
`stopTimeoutMs` (default 15000, between the stop signal and the kill).

- The workload starts when the environment is created or resumed, with the directory as its working directory and
  the environment's `env` on top of the provider's environment. Its output goes to `workload.log` in the
  environment's directory. `pause()` asks it to stop (`SIGTERM`, then `SIGKILL` after `stopTimeoutMs`) and keeps its
  files; `destroy()` removes the directory.
- `running` means the workload process is alive. A workload that exited by itself is `unknown` until the environment
  is resumed; asking for its endpoint then fails with `workload_ended` and the last line the workload wrote. A
  provider using the default policy takes over the environments that were not paused: it starts each workload again, first
  stopping the one the previous process left behind (only if its process ID still carries the same command line).
- `exec()` runs on this machine as the user who runs the provider, in the environment's directory unless `cwd` names
  another; `node` is the provider's own executable. A command without a confirmed exit is uncertain, as with Docker.
- File operations reach the environment's directory, named by the `directory` field of `EnvironmentInfo`, and
  nothing else: `..`, a relative path and a link that points out of it are refused, and writes replace the name, not
  what a link points to. An environment that is not running accepts no files.
- No lifetime: `timeoutSeconds`, `onTimeout` and `setTimeout()` are checked and not enforced. No isolation, no
  egress restrictions, no backups, no snapshot recovery.

### Handing a native Agent Host to another coordinator

A native profile with a nonempty `hostVersion` opts into handoff on macOS and Linux. The command must
serve Agent Host on loopback with `host.json` and `token` in the environment directory. On a managed
restart, call `closeWorkloads("restart")` before exiting. A new provider uses `httpEndpoint()` to verify
the saved PID, command, port, process start, connected socket owner and authenticated health.
Linux records the boot ID and process start ticks. macOS records the start time in UTC with the C locale.
The provider verifies the accepted socket before sending any bearer. A pre-handoff receipt with only
a PID and command supports stopping the matching workload and starting a fresh one, never adoption.
A conflicting legacy wall-clock stamp blocks automatic adoption. Explicit resume or shutdown can
migrate it only after verifying the private working directory and rechecking the command and process
identity. A conflicting Linux boot ID or start tick cannot be overridden. Explicit resume may replace
a verified unresponsive Host. Pass `repairUnhealthyHost: false` for automatic reconciliation.

A changed version, command or configuration sets `hostUpdatePending` on `info()`. The caller should
drain all users of that Host before pause and resume. Explicit shutdown uses `closeWorkloads("stop")`
and retains the environment directory. Ordinary native workloads keep their existing lifecycle.

## Semantics that matter

- `pause()` confirms that the request was accepted. Poll `info()` until paused before resuming. Lifetime expiry saves a filesystem snapshot and stops compute; process memory is not resumed.
- Resume reuses an existing ID; a missing environment is never silently replaced.
- `modelAccounts` on `create()`, or as `resume(id, seconds, { modelAccounts })`, holds the environment to its own
  account at a model service, for example `{ openai: ['<ChatGPT account id>'] }`: the gateway then refuses a request
  that carries another account's credential, so the environment cannot hand data to someone else's account at the same
  provider. Omit it to keep what is stored; `{}` removes it. Like the service list, it applies from the next start.
  See the [gateway notes](cloudflare/README.md#managed-secrets-network-restrictions-and-independent-backups).
- The Cloudflare gateway admits the same reviewed model endpoints in all environments. The [shared network policy](cloudflare/README.md#managed-secrets-network-restrictions-and-independent-backups) applies at creation and resume. Account and credential bindings remain per environment.
- Network failure is never interpreted as “missing” or successful command completion. A command without an observed exit marks execution uncertain; reconcile before pausing or retrying.
- Serialize lifecycle changes and work per environment in your scheduler. Persist refs in your database, check ownership before passing them here, and retain an operation ID in metadata to reconcile creation after a lost response. Metadata filters help discovery; they are not an authorization boundary.

## Adding a provider

A provider implements `EnvironmentProvider` from [src/types.ts](src/types.ts): lifecycle (`create`, `info`, `list`, `resume`, `pause`, `destroy`, `setTimeout`), command execution (`exec`, with `hasUncertainExecution` / `resetExecutionUncertainty`), files (`readFile`, `writeFile`, `removeFile`, `listFiles`) and `httpEndpoint`. [src/cloudflare.ts](src/cloudflare.ts) is the reference implementation.

1. Add `src/<provider>.ts` exporting `create<Provider>Provider(options)`.
2. Register its `kind` in the `factories` table in [src/config.ts](src/config.ts) so configuration files can select it.
3. Export it from [src/index.ts](src/index.ts) and add tests against a local fixture under `test/`.

Keep credentials in private key files referenced by the configuration, never in metadata or refs.

## Verification

```sh
npm test
npm run test:package
```

The gateway has its own checks: `npm ci && npm run check && npm test` in `cloudflare/`, and `node --test cloudflare/backup/test/*.test.mjs`. These tests use local fixtures and do not create cloud environments.
