<div align="center">

# Agent Kit

[English](README.md) | **简体中文**

**用原生编程 Agent 做产品的四个现成积木。**

把聊天渠道收进同一套对话，用一套接口跑九种原生编程 Agent，
让它们用上外部服务却碰不到你的连接器凭证，再统一管好云端、Docker 和本机的运行环境。

[![Release](https://img.shields.io/github/v/release/Olorinm/agent-kit?include_prereleases&label=release)](https://github.com/Olorinm/agent-kit/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)

<img src="docs/images/architecture.svg" width="820" alt="人通过聊天渠道找到 Router；Router 把消息投递给 Host；Host 在 Environment 提供的运行环境里驱动原生 Agent 内核，并通过 Connectors 访问外部服务">

</div>

## 四个包

每个包都能单独用，也可以四个凑齐一起用，共享同一个版本号。想看用它们搭出的成品？看 [Mau](https://github.com/Olorinm/mau/blob/main/README.zh-CN.md)。

| | 包 | 做什么 |
| --- | --- | --- |
| 🔀 | [**Router**](packages/router/README.zh-CN.md) | 把飞书、微信、Telegram、邮件、网页和推送收到同一份聊天记录里。每个 Agent 配独立持久队列，重启后能接回已知状态，不会把结果不明的任务重跑一遍。 |
| 🧠 | [**Host**](packages/host/README.zh-CN.md) | 用一套嵌入式或 HTTP 接口驱动九种原生编程 Agent（Codex、Claude Agent、Pi、OpenCode、Kimi Code、Antigravity、DeepSeek Harness、Hermes、OpenClaw）。保留各自的会话、工具、模型菜单和审批方式，还带 Host Link，让内网电脑主动连出来配对。 |
| 🔌 | [**Connectors**](packages/connectors/README.zh-CN.md) | 把 Google Workspace、GitHub、Notion、飞书和浏览器做成工具给 Agent 用。连接器凭证留在沙箱外面，每项操作都能单独设 `allow` / `ask` / `deny`，写操作默认要绑定具体内容的单次批准。 |
| 📦 | [**Environment**](packages/environment/README.zh-CN.md) | 用一套 TypeScript 接口和 CLI 创建、暂停、恢复和删除运行环境。内置 Cloudflare 容器（带出网/模型网关和加密备份）、本地 Docker 和不装容器的 native 进程三种模式。 |

## 为什么选 Agent Kit

- **保留原生能力，不把好用的功能砍掉。** Host 沿用每个 Agent 自己的会话、工具、模型列表和审批方式；不同内核能做什么、不能做什么直接查得到，不强行抹平。
- **连接器凭证留在沙箱外面。** 读操作直接跑，写操作默认等你给一个绑定具体操作、短时效且只能用一次的批准。
- **多端合进一个收件箱，没有公网地址的电脑也能连。** Router 把各渠道收进同一份记录和持久队列；Host Link 让没有公网地址的 Host 主动连出来接入 Router。
- **从笔记本到云端，用同一套接口管环境。** 不管是本机进程、本地 Docker 还是 Cloudflare 容器，创建、暂停和恢复的写法都一样。隔离程度和备份能力因环境而异，见下文。

## 快速开始

用你电脑上已经装好并登录的 Agent 马上跑起来（下面以 Codex 为例，需要 Node.js 24+）：

```sh
mkdir my-agent && cd my-agent && npm init -y
npm install https://github.com/Olorinm/agent-kit/releases/download/v0.11.0-alpha.40.agy.1/olorinm-agent-host-0.11.0-alpha.40.agy.1.tgz

npx agent-host init --kernel codex --cwd . --config host.json
npx agent-host doctor --config host.json
npx agent-host run --config host.json --session first "Explain the files in this directory"
```

继续同一个原生对话时再传 `--session first` 就行；写脚本时加上 `--json` 可以直接拿事件记录。

接下来按需看：

| 我想…… | 从这里开始 |
| --- | --- |
| 把 Agent 嵌入后端，或作为 HTTP 服务来跑 | [Host 快速开始](packages/host/docs/quickstart.md)（英文） |
| 连上用户自己电脑里跑着的 Agent | [Host Link](packages/host/docs/host-link.md)（英文） |
| 让人从聊天软件里给 Agent 发消息 | [Router](packages/router/README.zh-CN.md) |
| 让 Agent 用上 Gmail、GitHub、Notion、飞书或浏览器 | [Connectors](packages/connectors/README.zh-CN.md) |
| 在云端、Docker 或本机进程环境里跑 Agent | [Environment](packages/environment/README.zh-CN.md) |

## 安装

四个包以 `.tgz` 压缩包发布在 [GitHub Releases](https://github.com/Olorinm/agent-kit/releases)，不在 npm registry 上。它们共用同一个版本号并附带 `SHA256SUMS`，变更记录见 [CHANGELOG.md](CHANGELOG.md)（英文）。

| 包 | npm 名称 | 发布文件 |
| --- | --- | --- |
| Router | `@agent-router/server` | `agent-router-server-<version>.tgz` |
| Host | `@olorinm/agent-host` | `olorinm-agent-host-<version>.tgz` |
| Connectors | `@olorinm/agent-connectors` | `olorinm-agent-connectors-<version>.tgz` |
| Environment | `@olorinm/agent-environment` | `olorinm-agent-environment-<version>.tgz` |

```sh
npm install https://github.com/Olorinm/agent-kit/releases/download/v<version>/<asset>
```

## 使用前先了解

- **还在早期（Alpha）。** Agent Kit 处于 alpha 阶段，不承诺生产级稳定，也没做过独立安全审计。漏洞上报和完整安全边界见 [SECURITY.md](SECURITY.md)（英文）。
- **九种内核的实测范围。** 不同内核支持的能力不一样，先看 [内核支持矩阵](packages/host/docs/kernel-support.md)（英文）。截至最近一次核对（2026-12-12），Hermes 和 OpenClaw 只过了协议测试、还没有真模型实测；DeepSeek Harness 用的是 RC 版 CLI，暂不支持历史回放、分叉（fork）、删除、中途插话（steering）和压缩。另外，Host 不帮你装内核、不搬登录态，也不管开远程沙箱。
- **权限与隔离边界。** Host HTTP 服务默认只监听 `127.0.0.1`，令牌代表单一受信用户，不是多租户权限系统。Connectors 的「凭证不进沙箱」只管外部服务凭证，不管模型凭证；KMS 加密是生产可选配置；Connectors 的 Cloudflare 部署只是一个窄范围的只读代理，不含 OAuth 存储和写审批。Environment 的 `native` 模式没有任何隔离、出网限制或备份，`docker` 模式只适合本机试用。

## 开发

根目录不设 workspace，进单个包目录安装、测试和构建就行（`cd packages/host && npm ci && npm test`）。CI 只跑有改动那个包的工作流。贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)（英文），发版流程见 [.github/workflows/release.yml](.github/workflows/release.yml)。

## 许可

[MIT](LICENSE)。各个包的目录里可能有额外的声明。
