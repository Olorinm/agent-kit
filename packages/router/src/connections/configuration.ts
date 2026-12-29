import { HostChanges } from "../execution/changes.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { privateFile, loadFeishuCredentials } from "../services/feishu/cli.js";
import {
  agentChannelConfigSchema,
  createChannelRuntime,
  loadChannelConfiguration,
  type AgentChannelConfig,
} from "../service/channels.js";
import type { ManagedAgent, ManagedService } from "../service/managed.js";
import type { AgentRuntime } from "../agents/runtime.js";
import type { HostPort, HostTransport } from "../execution/host.js";
import { HostLinks } from "../execution/host-links.js";
import { WorkError } from "../execution/work.js";
export interface HostBindingProvider {
  assertReady(agentId: string, binding: string): void;
  /** Called, possibly repeatedly, while deliverable work waits on a binding that is not ready. Must not block or throw. */
  wake?(agentId: string, binding: string): void;
  host(agentId: string, binding: string, guard?: import("../execution/outbound.js").OutboundGuard): HostPort;
  /** The Host's v1 paths for a read-only check; `ServiceHttp` is one. */
  http(agentId: string, binding: string): HostTransport;
}

export const connectionOptionsSchema = z
  .object({
    mailServices: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
            label: z.string().min(1).max(100),
            url: z.url(),
            attachmentOrigins: z.array(z.url()).default([]),
          })
          .strict(),
      )
      .max(20)
      .default([]),
  })
  .strict();
export type ConnectionOptions = z.infer<typeof connectionOptionsSchema>;

/** Owner-scoped channel connections; Host bindings come only from trusted application code. */
export class ConnectionConfiguration {
  readonly directory: string;
  readonly options: ConnectionOptions;
  private service!: ManagedService;
  private readonly changes = new HostChanges();
  private pending = new Map<string, AgentChannelConfig>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly stateDirectory: string,
    options: string | z.input<typeof connectionOptionsSchema>,
    readonly hosts?: HostBindingProvider,
  ) {
    this.options = connectionOptionsSchema.parse(
      typeof options === "string" ? JSON.parse(readFileSync(options, "utf8")) : options,
    );
    if (new Set(this.options.mailServices.map((mail) => mail.id)).size !== this.options.mailServices.length)
      throw new Error("duplicate_mail_service");
    for (const raw of [...this.options.mailServices.map((mail) => mail.url)]) {
      const url = new URL(raw);
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash ||
        url.search
      )
        throw new Error("invalid_mail_service_url");
    }
    this.directory = resolve(stateDirectory, "connections");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    privateFile(join(this.directory, ".gitignore"), "*\n");
  }
  attach(service: ManagedService) {
    this.service = service;
  }
  /** Who resolves a binding: Router's own host links for `link:<linkId>`, the product's provider for the rest. */
  provider(binding: string): HostBindingProvider {
    const hosts = HostLinks.isBinding(binding) ? this.service.hostLinks : this.hosts;
    if (!hosts) throw new WorkError("host_binding_provider_required", 503);
    return hosts;
  }
  agentDirectory(id: string): string {
    z.uuid().parse(id);
    return join(this.directory, "agents", id);
  }
  configuration(agent: ManagedAgent): AgentChannelConfig | undefined {
    const pending = this.pending.get(agent.id);
    if (pending) return pending;
    const file = join(this.agentDirectory(agent.id), "channels.json");
    if (existsSync(file)) return loadChannelConfiguration(file).agents[0];
    return undefined;
  }
  private runtime(
    agent: ManagedAgent,
    runtime: AgentRuntime,
    config?: AgentChannelConfig,
  ) {
    if (!config) return undefined;
    const binding = config.host?.binding, hosts = binding ? this.provider(binding) : undefined;
    const external = !!binding && HostLinks.isBinding(binding);
    const guard = config.host && this.service.dependencies.outboundGuard?.({
      agentId: agent.id, owner: agent.owner, external, ...(binding ? { binding } : {}),
    });
    if (guard && !external) throw new WorkError("guard_requires_linked_host", 409);
    return createChannelRuntime(
      agent,
      runtime,
      config,
      this.agentDirectory(agent.id),
      (name) => {
        const issued = this.service.issue(agent.id, name);
        return {
          id: issued.instance.id,
          validate: () => {
            this.service.instance(issued.token, agent.id);
            if (binding) hosts!.assertReady(agent.id, binding);
          },
          ...(binding && hosts!.wake
            ? { wake: () => hosts!.wake!(agent.id, binding) }
            : {}),
        };
      },
      binding ? hosts!.host(agent.id, binding, guard) : undefined,
      { guard, changes: this.changes, onRuntimeChange: this.service.dependencies.onRuntimeChange, channelIntervals: this.service.dependencies.channelIntervals, persons: this.service.persons,
        identity: this.service.identity, attachments: this.service.attachments, ...this.service.roomOptions(agent),
        watching: (sessionKey) => this.service.hubs.hub(agent.owner).watching(agent.id, sessionKey) },
    );
  }
  factory = async (agent: ManagedAgent, runtime: AgentRuntime) =>
    this.runtime(agent, runtime, this.configuration(agent));
  assertFeishuAvailable(appId: string, agentId: string) {
    for (const agent of this.service.agents()) {
      if (agent.id === agentId) continue;
      for (const connection of this.configuration(agent)?.connections ?? []) {
        if (connection.kind !== "feishu") continue;
        const existing = loadFeishuCredentials(connection.credentialsFile).credentials.appId;
        if (existing === appId) throw new WorkError("feishu_app_already_connected", 409);
      }
      // Credentials may have landed before a previous binding failed.
      const saved = join(this.agentDirectory(agent.id), "feishu", "credentials.json");
      if (existsSync(saved) && loadFeishuCredentials(saved).credentials.appId === appId)
        throw new WorkError("feishu_app_already_assigned", 409);
    }
  }
  assertTelegramAvailable(token: string) {
    for (const agent of this.service.agents())
      for (const connection of this.configuration(agent)?.connections ?? []) {
        if (connection.kind !== "telegram") continue;
        const existing = readFileSync(connection.botTokenFile, "utf8").trim();
        if (existing.split(":")[0] === token.split(":")[0])
          throw new WorkError("telegram_bot_already_connected", 409);
      }
  }
  /** Explicitly start fresh execution sessions while preserving channel identities and history. */
  replaceHost(owner: string, agentId: string, host: NonNullable<AgentChannelConfig["host"]>) {
    return this.edit(owner, agentId, config => { config.host = host; }, undefined, true);
  }
  async edit(
    owner: string,
    agentId: string,
    update: (config: AgentChannelConfig) => void,
    signal?: AbortSignal,
    resetExecution = false,
  ) {
    const operation = this.queue
      .catch(() => {})
      .then(async () => {
        signal?.throwIfAborted();
        const agent = this.service.owned(agentId, owner),
          directory = this.agentDirectory(agentId);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const prior = this.configuration(agent);
        const configurationFile = join(directory, "channels.json");
        const priorFile = existsSync(configurationFile)
          ? readFileSync(configurationFile, "utf8")
          : undefined;
        let commitAttempted = false;
        const config = agentChannelConfigSchema.parse(
          structuredClone(prior ?? { agentId, connections: [] }),
        );
        update(config);
        if (resetExecution && JSON.stringify(prior?.host) === JSON.stringify(config.host))
          throw new WorkError("host_replacement_requires_new_binding", 409);
        agentChannelConfigSchema.parse(config);
        // Validate all accounts together before replacing a connection. Never start two consumers for one account.
        const all = this.service
          .agents()
          .map((item) =>
            item.id === agentId ? config : this.configuration(item),
          )
          .filter(Boolean) as AgentChannelConfig[];
        const validationFile = join(this.directory, "validation.json");
        privateFile(validationFile, { agents: all });
        try {
          loadChannelConfiguration(validationFile);
        } finally {
          unlinkSync(validationFile);
        }
        const runtime = await this.service.runtime(agentId),
          priorScope = runtime.store.get<string>(
            "communication_host",
            "scope",
          );
        let hasRuns =
          runtime.store.runs.recent(1).length > 0;
        const executionCollections = ["communication_host", "execution_sessions", "communication_runs",
          "communication_run_events", "communication_tools"];
        let savedExecution: Array<{ collection: string; rows: Array<{ id: string; value: unknown }> }> | undefined;
        const restore = () => {
          if (savedExecution) runtime.store.transaction(() => {
            for (const { collection, rows } of savedExecution!) {
              for (const { id } of runtime.store.entries(collection)) runtime.store.delete(collection, id);
              for (const { id, value } of rows) runtime.store.set(collection, id, value);
            }
          });
          if (!hasRuns) {
            if (priorScope)
              runtime.store.set(
                "communication_host",
                "scope",
                priorScope,
              );
            else runtime.store.delete("communication_host", "scope");
          }
          this.pending.delete(agentId);
          if (commitAttempted) {
            if (priorFile !== undefined)
              privateFile(configurationFile, priorFile);
            else if (existsSync(configurationFile))
              unlinkSync(configurationFile);
          }
        };
        try {
          await this.service.configureRuntime(
            agentId,
            async (agent, runtime) => {
              signal?.throwIfAborted();
              hasRuns =
                runtime.store.runs.recent(1).length > 0;
              if (resetExecution) runtime.store.transaction(() => {
                savedExecution = executionCollections.map(collection => ({ collection, rows: runtime.store.entries(collection) }));
                for (const { collection, rows } of savedExecution) for (const { id } of rows) runtime.store.delete(collection, id);
                runtime.store.set("communication_host", "session_generation", randomUUID());
              });
              else if (!hasRuns) runtime.store.delete("communication_host", "scope");
              this.pending.set(agentId, config);
              return this.runtime(agent, runtime, config);
            },
            async (agent, runtime) => {
              restore();
              return this.runtime(agent, runtime, prior);
            },
            () => {
              signal?.throwIfAborted();
              commitAttempted = true;
              privateFile(configurationFile, { agents: [config] });
              this.pending.delete(agentId);
            },
          );
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === "session_storage_changed"
          )
            throw new WorkError(error.message, 409);
          throw error;
        }
        return this.summary(agent);
      });
    this.queue = operation.catch(() => {});
    return operation;
  }
  /**
   * The credential files Router's own connect flows wrote for a connection (`connections.ts`, `routes.ts`).
   * A file the operator configured under another name or outside the agent directory is not Router's to delete.
   */
  private written(agentId: string, connection: AgentChannelConfig["connections"][number]): string[] {
    const directory = this.agentDirectory(agentId);
    const [file, name] = connection.kind === "feishu" ? [connection.credentialsFile, join("feishu", "credentials.json")]
      : connection.kind === "weixin" ? [connection.credentialsFile, "weixin.json"]
      : connection.kind === "telegram" ? [connection.botTokenFile, "telegram-token"]
      : connection.kind === "grove-mail" ? [connection.apiKeyFile, "mail-key"] : [];
    if (!file || !name || resolve(directory, file) !== join(directory, name)) return [];
    // The Feishu directory holds the credentials, the app secret and the creation marker of this one app.
    return [join(directory, connection.kind === "feishu" ? "feishu" : name)];
  }
  /** Remove one configured connection, then its credential files. Stored messages and sessions stay. */
  remove(owner: string, agentId: string, connectionId: string) {
    let files: string[] = [];
    const operation = this.edit(owner, agentId, (config) => {
      const connection = config.connections.find((item) => item.id === connectionId);
      if (!connection) throw new WorkError("connection_not_found", 404);
      files = this.written(agentId, connection);
      config.connections = config.connections.filter((item) => item !== connection);
    }).then((summary) => {
      for (const file of files) rmSync(file, { recursive: true, force: true });
      return summary;
    });
    // A later edit (connecting the same platform again) waits until the files are gone.
    this.queue = operation.catch(() => {});
    return operation;
  }
  /** Quiesce delivery and reject running/unknown work before a trusted lifecycle operation. */
  async withStoppedRuntime(owner: string, agentId: string, operation: () => Promise<void>, rollback: () => Promise<void>) {
    this.service.owned(agentId, owner);
    await this.service.configureRuntime(agentId,
      async (agent, runtime) => { await operation(); return this.factory(agent, runtime); },
      async (agent, runtime) => { await rollback(); return this.factory(agent, runtime); });
  }
  summary(agent: ManagedAgent) {
    const config = this.configuration(agent);
    return {
      agent,
      host: config?.host
        ? { runtimeId: config.host.runtimeId }
        : null,
      connections: (config?.connections ?? []).map((connection) => ({
        id: connection.id,
        kind: connection.kind,
      })),
    };
  }
}
