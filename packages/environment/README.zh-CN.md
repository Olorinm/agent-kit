# Agent Environment

[English](README.md) | [简体中文](README.zh-CN.md)

用一套 TypeScript API 和 CLI，为任意 Agent 创建和管理执行环境。

目前提供三个供应商。**Cloudflare** 通过运维网关调用 Cloudflare 原生的 Durable Object
Container API；网关源码和独立的加密恢复备份在 [cloudflare/](cloudflare/README.md)。**Docker**
把环境跑成本机的容器，不需要云账号，用来在自己的电脑上试用，见 [Docker（本地）](#docker本地)。
**Native** 不使用容器，直接在本机上把每个环境跑成一条命令，见 [Native（本机进程）](#native本机进程)。

```text
上层服务
        │ 选择供应商和模板，保存环境 ID
Agent Environment
        ├── Cloudflare 网关（cloudflare/）
        │           └── 容器：工具、Agent 运行时
        ├── 本机 Docker
        │           └── 容器：工具、Agent 运行时
        └── 本机，直接运行
                    └── 你的工作负载命令，以你的用户身份
```

## 提供什么

- 创建、查询、列出、暂停、恢复、续期和销毁环境。
- 执行命令，流式返回标准输出和错误输出，保留退出码，支持取消。
- 按原始字节读写文件、递归列出文件。
- 为环境内某个端口返回带鉴权的 HTTP 地址。

镜像、CPU、内存和磁盘由网关**模板**定义。环境里运行 Codex、Pi、Claude Code 还是其他内核，由调用方的镜像或启动命令决定。

这是独立库和运维 CLI。账号、用户归属、配额、Agent 绑定与调度由上层负责；[Mau](https://github.com/Olorinm/mau) 是其中一个调用方，见[接入说明](docs/integration.md)。

## 开始使用

需要 Node.js 24+，以及已部署的 [Cloudflare 网关](cloudflare/README.md)；用 [Docker 供应商](#docker本地)时只需要本机 Docker。

```sh
npm ci
npm run build
node dist/cli.js --help
```

把[配置示例](examples/providers.json)复制到仓库外，填入网关地址和密钥文件路径；密钥文件权限设为 `0600`。这里使用的是网关的控制凭据，不是 Cloudflare 账号令牌。

```sh
node dist/cli.js create --config /secure/providers.json --provider cloudflare --template node24 --seconds 600
# 将返回的 {"provider":"cloudflare","id":"..."} 存入 Agent 的环境绑定。
node dist/cli.js exec --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID -- node --version
node dist/cli.js pause --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
node dist/cli.js resume --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
node dist/cli.js destroy --config /secure/providers.json --provider cloudflare --id ENVIRONMENT_ID
```

在其他项目中使用时，安装 GitHub Release 里的包（或 `npm pack` 后安装生成的包）；没有发布到 npm。

## Docker（本地）

`docker` 类型通过 `docker` 命令把每个环境跑成本机的一个容器。这样不需要 Cloudflare 账号，也不需要密钥文件，
就能在自己的电脑上跑起用到这个包的产品：

```json
{ "providers": [{ "id": "local", "kind": "docker" }] }
```

```sh
node dist/cli.js create --config providers.json --provider local --template node24
```

可选字段：`dockerPath`（默认 `docker`）、`maxEnvironments`（默认 3，已停止的环境也算）、`ports`（默认 `[37420]`）。

**只用于在自己的机器上试用，不要用于生产：**

- **不限制出网。** 本地提供程序忽略 `modelAccounts`。本地环境能访问整个互联网，
  以及你这台机器能访问的网络。
- **除 Docker 本身外没有隔离。** 命令在容器里以 root 运行，不限 CPU 和内存。能使用 Docker 的人都能进入环境。
  `env` 的值作为 `docker` 参数传入：本机其他用户能在进程列表里看到，`create` 传入的还能用 `docker inspect` 看到。
- **没有到期时间。** `capabilities.automaticPause` 为 `false`：`timeoutSeconds`、`onTimeout` 和 `setTimeout()`
  只做校验，不会执行。环境一直运行，直到被暂停或销毁。
- 没有备份，也没有快照恢复。

其余行为与 Cloudflare 网关一致，调用方不用改：

- 模板 `node24` 在第一次使用时基于 `node:24-trixie-slim` 构建，标签为 `agent-environment-node24:<hash>`：
  Debian trixie 加 Node 24，命令和文件传输以 root 执行，另有给 Agent 运行时用的 `user`（uid 1001，`/home/user`）。
  容器等到 `/opt/agent-environment/start.sh` 出现后运行它，所以[网关的启动脚本](cloudflare/examples/start-host.sh)可以直接用。
- `pause()` 停止容器，停好才返回。文件保留，进程不保留。`resume()` 重新启动容器，启动脚本会再跑一遍。
  因为其他原因停止的容器（Docker 重启、电脑重启、启动脚本退出）同样显示为 `paused`，可以恢复。
- `httpEndpoint()` 返回 `http://127.0.0.1:<端口>`，没有请求头。只有 `ports` 里的端口会发布，且只发布在本机回环地址上。
  主机端口由 Docker 在每次启动时分配，恢复后要重新获取。
- 超时或被取消的命令会连同它的子进程在容器里被终止，并标记为执行结果不确定。同一进程内有命令或文件传输在进行时，
  `pause`、`resume`、`destroy` 会以 `environment_busy` 拒绝。

`AGENT_ENVIRONMENT_DOCKER_TEST=1 npm test` 会多跑一个针对本机 Docker 的完整生命周期测试。

## Native（本机进程）

`kind` 为 `native` 时，每个环境就是本机上的一个目录和一条命令，没有容器。它面向要使用本机已有程序的产品：
工作负载拥有运行供应商的用户的文件、凭证和网络，与用户之间没有任何隔离。

```json
{ "providers": [{ "id": "here", "kind": "native", "root": "environments",
  "command": ["node", "/opt/workload/dist/cli.js", "serve", "--config", "host.json", "--port", "{port}"] }] }
```

```sh
node dist/cli.js create --config providers.json --provider here --template native
```

`root` 存放每个环境自己的目录，相对于配置文件解析。每个环境的工作负载都是这条 `command`，参数里的
`{port}` 每次启动时替换为一个空闲的回环端口，`httpEndpoint()` 返回的也是它。可选配置：`ports`（默认
`[37420]`，只接受这些目标端口）和 `stopTimeoutMs`（默认 15000，发出停止信号到强制结束之间的等待）。

- 创建或恢复环境时启动工作负载，工作目录就是环境目录，环境的 `env` 叠加在供应商自己的环境变量上。输出写入
  环境目录里的 `workload.log`。`pause()` 让它停止（先 `SIGTERM`，`stopTimeoutMs` 后 `SIGKILL`），保留文件；
  `destroy()` 删除整个目录。
- `running` 表示工作负载进程还活着。自己退出的工作负载在恢复前是 `unknown`，这时请求它的地址会失败并给出
  `workload_ended` 和它最后写出的一行。供应商重启后会接管没被暂停的环境：先停掉上一个进程留下的工作负载
  （只有进程 ID 上仍然是同一条命令行时才停），再重新启动。
- `exec()` 以运行供应商的用户身份在本机执行，默认在环境目录里，`cwd` 可以指定其他绝对路径；`node` 指向供应商
  自己的可执行文件。没有确认退出的命令标记为执行结果不确定，与 Docker 相同。
- 文件操作只能到达环境自己的目录，也就是 `EnvironmentInfo` 的 `directory`：`..`、相对路径和指向目录外的链接都会
  被拒绝，写入替换的是文件名，不会顺着链接写到别处。没有运行的环境不接受文件。
- 不设期限：`timeoutSeconds`、`onTimeout` 和 `setTimeout()` 只做校验，不生效。没有隔离、没有出网限制、没有备份、
  没有快照恢复。

## 需要注意的行为

- `pause()` 只确认请求已受理；查询到 `paused` 后再恢复。到期会保存文件系统快照并停止计算，不恢复进程内存。
- 恢复使用原来的环境 ID；环境丢失会报错，不会偷偷新建。
- 每个 Cloudflare 环境都能访问同一组[已审查的模型接口](cloudflare/README.md#managed-secrets-network-restrictions-and-independent-backups)。创建和恢复环境时，网关都采用这组规则。账号和凭证依然按环境配置。
- 断线不会被当成“环境不存在”或“命令成功”。没有确认退出的命令会标记为执行结果不确定，核对后再暂停或重试。
- 上层需要按环境串行处理生命周期变更和工作，并持久化环境归属；创建请求丢失响应时，用自己记录的操作标识核对后再决定是否重试。metadata 筛选不是用户隔离措施。

## 新增供应商

供应商实现 [src/types.ts](src/types.ts) 里的 `EnvironmentProvider`：生命周期（`create`、`info`、`list`、`resume`、`pause`、`destroy`、`setTimeout`）、命令执行（`exec` 以及 `hasUncertainExecution` / `resetExecutionUncertainty`）、文件（`readFile`、`writeFile`、`removeFile`、`listFiles`）和 `httpEndpoint`。参考实现是 [src/cloudflare.ts](src/cloudflare.ts)。

1. 新增 `src/<供应商>.ts`，导出 `create<Provider>Provider(options)`。
2. 在 [src/config.ts](src/config.ts) 的 `factories` 表里登记它的 `kind`，配置文件才能选用。
3. 在 [src/index.ts](src/index.ts) 导出，并在 `test/` 下用本地夹具写测试。

凭据只放在配置引用的私有密钥文件里，不要写进 metadata 或环境 ID。

## 验证

```sh
npm test
npm run test:package
```

网关另有检查：在 `cloudflare/` 下 `npm ci && npm run check && npm test`，以及 `node --test cloudflare/backup/test/*.test.mjs`。这些测试只用本地夹具，不会创建云端环境。
