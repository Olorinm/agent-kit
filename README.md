<div align="center">

# Agent Kit

**English** | [简体中文](README.zh-CN.md)

**Four building blocks for products powered by native coding agents.**

Bring chat apps into one inbox, run nine native coding agents behind one API,
let them use your external services without handing over your connector credentials, and manage cloud, Docker, or local environments the same way.

[![Release](https://img.shields.io/github/v/release/Olorinm/agent-kit?include_prereleases&label=release)](https://github.com/Olorinm/agent-kit/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)

<img src="docs/images/architecture.svg" width="820" alt="People reach Router through chat channels; Router delivers to Host; Host drives a native agent kernel inside an environment from Environment and calls Connectors for external services">

</div>

## The packages

Use any package on its own, or use all four together—they ship under one shared version. Want to see a finished product built from them? Check out [Mau](https://github.com/Olorinm/mau).

| | Package | What it does |
| --- | --- | --- |
| 🔀 | [**Router**](packages/router/README.md) | Connects Feishu, Weixin, Telegram, email, web, and push into one shared chat history. Each agent gets a durable work queue that recovers known state after restarts without re-running ambiguous turns. |
| 🧠 | [**Host**](packages/host/README.md) | Drives nine native coding agents (Codex, Claude Agent, Pi, OpenCode, Kimi Code, Antigravity, DeepSeek Harness, Hermes, OpenClaw) from your backend or over HTTP. Keeps native sessions, tools, model menus, and approvals—plus Host Link so private machines can dial out and pair. |
| 🔌 | [**Connectors**](packages/connectors/README.md) | Gives agents Google Workspace, GitHub, Notion, Feishu, and a browser as tools. Keeps connector credentials outside the sandbox, with per-action `allow` / `ask` / `deny` rules and single-use write approvals tied to the exact action. |
| 📦 | [**Environment**](packages/environment/README.md) | One TypeScript API and CLI to create, pause, resume, and remove execution environments. Includes Cloudflare containers (with an egress/model gateway and encrypted backups), local Docker, and container-free native processes. |

## Why Agent Kit

- **Keep what makes each agent good.** Host keeps every harness's own sessions, tools, model pickers, and approval flow, and tells you upfront what each one supports instead of flattening everything to the lowest common denominator.
- **Keep connector credentials out of the sandbox.** Reads run right away; writes wait by default for short-lived, single-use approvals bound to the exact operation.
- **One inbox across channels, plus machines behind NAT.** Router keeps one history and a durable queue across chat apps. Host Link lets a Host on a machine with no public address connect out to Router.
- **Same runtime API from laptop to cloud.** Create, pause, and resume local processes, Docker containers, and Cloudflare sandboxes the same way. Isolation and backups vary by provider; see below.

## Quick start

Try Host right away with a coding agent already installed and signed in on your machine (Codex below; needs Node.js 24+):

```sh
mkdir my-agent && cd my-agent && npm init -y
npm install https://github.com/Olorinm/agent-kit/releases/download/v0.11.0-alpha.40.agy.1/olorinm-agent-host-0.11.0-alpha.40.agy.1.tgz

npx agent-host init --kernel codex --cwd . --config host.json
npx agent-host doctor --config host.json
npx agent-host run --config host.json --session first "Explain the files in this directory"
```

Pass `--session first` again to continue the same native conversation, or add `--json` to get event records for scripts.

Where to go next:

| I want to… | Start here |
| --- | --- |
| Embed an agent in my backend or run it over HTTP | [Host quick start](packages/host/docs/quickstart.md) |
| Pair an agent running on a user's own computer | [Host Link](packages/host/docs/host-link.md) |
| Let people message an agent from chat apps | [Router](packages/router/README.md) |
| Let an agent use Gmail, GitHub, Notion, Feishu, or a browser | [Connectors](packages/connectors/README.md) |
| Run agents in cloud, Docker, or native environments | [Environment](packages/environment/README.md) |

## Install

Packages are published as `.tgz` archives on [GitHub Releases](https://github.com/Olorinm/agent-kit/releases), not on the npm registry. All four share one version and ship with `SHA256SUMS`. Release notes live in [CHANGELOG.md](CHANGELOG.md).

| Package | npm name | Release asset |
| --- | --- | --- |
| Router | `@agent-router/server` | `agent-router-server-<version>.tgz` |
| Host | `@olorinm/agent-host` | `olorinm-agent-host-<version>.tgz` |
| Connectors | `@olorinm/agent-connectors` | `olorinm-agent-connectors-<version>.tgz` |
| Environment | `@olorinm/agent-environment` | `olorinm-agent-environment-<version>.tgz` |

```sh
npm install https://github.com/Olorinm/agent-kit/releases/download/v<version>/<asset>
```

## Good to know

- **Still in alpha.** Agent Kit is early software: we do not claim production stability or an independent security audit. See [SECURITY.md](SECURITY.md) for vulnerability reporting and full security boundaries.
- **Kernel support varies.** Check the [kernel support matrix](packages/host/docs/kernel-support.md) before assuming every feature works everywhere. As of the latest check (2026-12-12), Hermes and OpenClaw are verified against protocol fixtures only (no live-model run yet), and DeepSeek Harness uses an RC CLI without history replay, fork, delete, steering, or compaction. Host does not install kernels, migrate logins, or spin up remote sandboxes for you.
- **Trust and isolation limits.** Host's HTTP server listens on `127.0.0.1` by default, and its bearer token represents one trusted owner—not multi-tenant isolation. Connectors keeps external service credentials outside the sandbox, not model credentials; KMS encryption is an optional production setup, and its Cloudflare deployment is a narrow read-only broker without OAuth storage or write approvals. Environment's `native` provider has no isolation, egress limits, or backups, and `docker` is meant for local trial.

## Development

There is no root workspace—install, test, and build inside each package (`cd packages/host && npm ci && npm test`). CI runs one workflow per changed package. See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [.github/workflows/release.yml](.github/workflows/release.yml) for releases.

## License

[MIT](LICENSE). Packages may include additional notices in their own directories.
