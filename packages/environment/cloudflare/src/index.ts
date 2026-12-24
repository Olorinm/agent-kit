import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { UUID, equalSecret, signAccess, verifyAccess, createSpec, lifetime, strings, codexAuthUsers } from "./security.mjs";
import { allowEgress, githubDestination, githubDownload, anthropicEndpoint, accountRefusal, modelAccounts, modelCredentials, MODEL_SERVICES } from "./egress.mjs";
import { CREDENTIAL_ID, GOOGLE_API_HOST, parseModelCredential, credentialView, needsRefresh, refreshOpenAiToken, injectOpenAiAuth, injectGoogleAuth, injectServiceAuth, placeholderAuth, installGuestAuth } from "./credentials.mjs";
import { maintenance, rotate, checkArchive } from "./rotation.mjs";
import { installAge, archiveAgent } from "./backup";

interface Env {
  SOURCE_REVISION?: string;
  SANDBOXES: DurableObjectNamespace<AgentSandbox>;
  CATALOG: DurableObjectNamespace<Catalog>;
  CONTROL_TOKEN: string;
  ACCESS_SIGNING_KEY: string;
  MAX_ENVIRONMENTS: string;
  BACKUPS: R2Bucket;
  BACKUP_POLICY?: string;
  BACKUP_RECIPIENT: string;
  AGE_KEY: string;
  AGE_SHA256: string;
  DAILY_RUNTIME_MINUTES: string;
}
interface RecordData {
  id: string;
  template: string;
  metadata: Record<string, string>;
  env: Record<string, string>;
  status: "creating" | "running" | "paused" | "missing" | "unknown";
  expires: number;
  onTimeout: "pause" | "kill";
  snapshot?: { id: string; size: number; createdAt: number };
  maintenance?: boolean;
  /** Model endpoints this environment may reach, chosen by the product. Absent means the default. */
  /** Per model service, the accounts this environment's requests must belong to. Absent means any account. */
  modelAccounts?: Record<string, string[]>;
  /** Per model service, the gateway-held credential ID injected on outbound requests. Absent means guest credentials. */
  modelCredentials?: Record<string, string>;
  codexAuthUsers?: string[];
}
interface StoredModelCredential {
  service: "openai" | "google" | "deepseek" | "github" | "anthropic";
  mode: "chatgpt" | "api_key" | "token";
  accessToken?: string;
  refreshToken?: string;
  accountId?: string;
  clientId?: string;
  apiKey?: string;
  /** The operator's own endpoint an Anthropic key is for; absent for the official API. */
  baseUrl?: string;
  expiresAt?: number;
  updatedAt: string;
}
/** What a credential lookup hands to the egress policy. A credential of another service comes without its secret. */
interface ResolvedModelCredential {
  service: StoredModelCredential["service"];
  mode: StoredModelCredential["mode"];
  accessToken?: string;
  apiKey?: string;
  accountId?: string;
  baseUrl?: string;
  renewable: boolean;
}
/** Public metadata of a stored credential, as `credentialView` builds it. */
interface ModelCredentialView {
  id: string;
  service: StoredModelCredential["service"];
  mode: StoredModelCredential["mode"];
  accountId?: string;
  expiresAt?: string;
  planType?: string;
  baseUrl?: string;
  renewable: boolean;
  updatedAt: string;
}
/**
 * Whether a selection names a stored credential of another service than the one it is selected for. Checked when an
 * environment is created or resumed; the egress policy checks again on every request, since a credential can be replaced.
 */
async function credentialMismatch(store: { getCredential(id: string): Promise<ModelCredentialView | null> }, selection: Record<string, string>) {
  for (const [service, id] of Object.entries(selection)) {
    const view = await store.getCredential(id);
    if (view && view.service !== service) return true;
  }
  return false;
}
class ApiError extends Error {
  constructor(readonly code: string, readonly status = 409, readonly details?: Record<string, unknown>) { super(code); }
}
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: unknown) => error instanceof ApiError
  ? json({ error: error.code, ...error.details }, error.status)
  : json({ error: "provider_operation_failed" }, 502);
const info = (r: RecordData, running: boolean) => ({
  id: r.id, template: r.template, metadata: r.metadata,
  state: r.status === "running" ? (running ? "running" : "unknown") :
    r.status === "creating" ? "unknown" : r.status,
  ...(r.maintenance ? { maintenance: true, snapshotId: r.snapshot?.id } : {}),
});
function bytes64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
async function body(request: Request) {
  if (Number(request.headers.get("Content-Length") ?? 0) > 24 * 1024 * 1024) throw new ApiError("body_too_large", 413);
  const text = await request.text();
  if (text.length > 24 * 1024 * 1024) throw new ApiError("body_too_large", 413);
  try { return JSON.parse(text); } catch { throw new ApiError("invalid_json", 400); }
}

// The gateway is operator-only. Mau remains responsible for end-user ownership,
// per-user quotas and stopping native Agent runs before pause/destroy.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/health") return json({ service: "agent-environment", provider: "cloudflare", version: 2, revision: env.SOURCE_REVISION ?? null });
      const app = /^\/v1\/app\/([^/]+)\/(\d+)(\/.*)?$/.exec(url.pathname);
      if (app) {
        const [, id, port] = app;
        if (!await verifyAccess(env.ACCESS_SIGNING_KEY, request.headers.get("X-Environment-Access"), id, Number(port)))
          return json({ error: "unauthorized" }, 401);
        return env.SANDBOXES.getByName(id).fetch(request);
      }
      if (!await equalSecret(request.headers.get("X-Environment-Control"), env.CONTROL_TOKEN))
        return json({ error: "unauthorized" }, 401);
      const catalog = env.CATALOG.getByName("environments");
      const credentials = env.CATALOG.getByName("credentials");
      if (url.pathname === "/v1/model-credentials" && request.method === "GET") {
        return json(await credentials.listCredentials());
      }
      const credMatch = /^\/v1\/model-credentials\/([^/]+)$/.exec(url.pathname);
      if (credMatch) {
        let credId: string;
        try { credId = decodeURIComponent(credMatch[1]); } catch { throw new ApiError("invalid_credential_id", 400); }
        if (!CREDENTIAL_ID.test(credId)) throw new ApiError("invalid_credential_id", 400);
        if (request.method === "PUT") {
          let parsed;
          try { parsed = parseModelCredential(await body(request)); } catch { throw new ApiError("invalid_model_credential", 400); }
          return json(await credentials.putCredential(credId, parsed, request.headers.get("If-None-Match") === "*"));
        }
        if (request.method === "GET") {
          const found = await credentials.getCredential(credId);
          return found ? json(found) : json({ error: "model_credential_missing" }, 404);
        }
        if (request.method === "DELETE") {
          const removed = await credentials.deleteCredential(credId);
          return removed ? json({ deleted: true }) : json({ error: "model_credential_missing" }, 404);
        }
        return json({ error: "method_not_allowed" }, 405);
      }
      if (url.pathname === "/v1/environments" && request.method === "POST") {
        let spec;
        try { spec = createSpec(await body(request)); } catch { throw new ApiError("invalid_create", 400); }
        // Before anything is reserved.
        if (spec.modelCredentials && await credentialMismatch(credentials, spec.modelCredentials))
          throw new ApiError("model_credential_service_mismatch", 400);
        const id = await catalog.reserve(spec.metadata);
        // Reserve before provisioning: a lost response can be reconciled via list.
        const result = await env.SANDBOXES.getByName(id).fetch(new Request("https://internal/create", {
          method: "POST", body: JSON.stringify({ ...spec, id }),
        }));
        return result;
      }
      if (url.pathname === "/v1/environments" && request.method === "GET") {
        const ids = await catalog.ids();
        const entries = await Promise.all(ids.map(async id => {
          const res = await env.SANDBOXES.getByName(id).fetch(new Request("https://internal/info"));
          if (!res.ok) throw new ApiError("list_incomplete", 502);
          return res.json();
        }));
        return json(entries);
      }
      const match = /^\/v1\/environments\/([^/]+)(?:\/(info|pause|resume|recover|timeout|exec|files|endpoint|security|backup|codex-auth))?$/.exec(url.pathname);
      if (!match || !UUID.test(match[1])) return json({ error: "not_found" }, 404);
      const [, id, action = "info"] = match;
      if (!await catalog.contains(id)) return json({ error: "environment_missing" }, 404);
      if (action === "endpoint" && request.method === "POST") {
        const { port } = await body(request);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError("invalid_port", 400);
        return json({
          url: `${url.origin}/v1/app/${id}/${port}`,
          headers: { "X-Environment-Access": await signAccess(env.ACCESS_SIGNING_KEY, id, port, Date.now() + 300000) },
        });
      }
      const path = request.method === "DELETE" && action === "info" ? "/destroy" : `/${action}`;
      const internal = new URL(path, "https://internal");
      internal.search = url.search;
      const forward = new Request(internal, request);
      forward.headers.delete("X-Environment-Control");
      const response = await env.SANDBOXES.getByName(id).fetch(forward);
      if (path === "/destroy" && response.ok) await catalog.remove(id);
      return response;
    } catch (error) { return fail(error); }
  },
  async scheduled(_event: ScheduledController, env: Env) {
    const ids = await env.CATALOG.getByName("environments").ids();
    for (const id of ids) {
      const result = await env.SANDBOXES.getByName(id).fetch(new Request("https://internal/maintenance", {method:"POST"}));
      console.log(JSON.stringify({event:"agent_backup_check",environment:id,ok:result.ok}));
    }
  },
} satisfies ExportedHandler<Env>;

/** This policy executes outside the guest. Guest root cannot change it. */
export class AgentEgress extends WorkerEntrypoint<Env, { modelAccounts?: Record<string, string[]>; modelCredentials?: Record<string, string>; modelEndpoints?: Record<string, string> }> {
  async fetch(request: Request) {
    const credentials = this.ctx.props.modelCredentials, endpoints = this.ctx.props.modelEndpoints;
    const target = new URL(request.url), host = target.hostname;
    // What a guest was refused and why, for the operator: the destination without its query, which may carry a secret.
    const refuse = (error: string, status = 403) => {
      console.log(JSON.stringify({ event: "egress_refused", error, method: request.method, host, path: target.pathname.slice(0, 200) }));
      return json({ error }, status);
    };
    if (!allowEgress(request.url, request.method, credentials, endpoints))
      return refuse("destination_not_allowed");
    // Every request, a WebSocket upgrade included, is checked before anything is sent upstream.
    if (credentials && Object.hasOwn(credentials, "openai") && (host === "chatgpt.com" || host === "api.openai.com")) {
      const store = this.env.CATALOG.getByName("credentials");
      let resolved;
      try { resolved = await store.resolveOpenAiCredential(credentials.openai); }
      catch { return refuse("model_credential_refresh_failed", 502); }
      if (!resolved) return refuse("model_credential_missing");
      const injected = injectOpenAiAuth(request.url, request.headers, resolved, this.ctx.props.modelAccounts);
      if (injected.error) return refuse(injected.error);
      const retryable = request.headers.get("upgrade") === null && resolved.mode === "chatgpt" && resolved.renewable;
      const retryCopy = retryable ? request.clone() : undefined;
      const response = await fetch(new Request(request, { headers: injected.headers }), { redirect: "manual" });
      if (response.status === 401 && retryCopy) {
        let refreshed;
        try { refreshed = await store.resolveOpenAiCredential(credentials.openai, { forceRefresh: true, priorToken: resolved.accessToken }); }
        catch { return response; }
        if (refreshed) {
          const retried = injectOpenAiAuth(retryCopy.url, retryCopy.headers, refreshed, this.ctx.props.modelAccounts);
          if (!retried.error && retried.headers) return fetch(new Request(retryCopy, { headers: retried.headers }), { redirect: "manual" });
        }
      }
      return response;
    }
    const service = host === GOOGLE_API_HOST ? "google" : host === "api.deepseek.com" ? "deepseek" :
      host === "api.anthropic.com" || endpoints?.anthropic && anthropicEndpoint(target, request.method, endpoints.anthropic) ? "anthropic" :
      githubDestination(target, request.method) ? "github" : undefined;
    if (service && credentials && Object.hasOwn(credentials, service)) {
      const resolved = await this.env.CATALOG.getByName("credentials").resolveServiceCredential(credentials[service], service);
      if (!resolved) return refuse("model_credential_missing");
      const injected = service === "google" ? injectGoogleAuth(request.url, request.headers, resolved) :
        injectServiceAuth(request, service, resolved);
      if (injected.error || !injected.headers) return refuse(injected.error ?? "model_credential_invalid");
      return fetch(new Request(new Request(injected.url, request), { headers: injected.headers }), { redirect: "manual" });
    }
    const refusal = accountRefusal(request.url, request.headers, this.ctx.props.modelAccounts);
    if (refusal) return refuse(refusal);
    // A download beside Git and the API goes out without the token, and without the placeholder a tool may have
    // attached in its place: a public file needs neither and a signed location carries its own.
    if (credentials && Object.hasOwn(credentials, "github") && githubDownload(target, request.method)) {
      const headers = new Headers(request.headers);
      for (const name of ["authorization", "cookie"]) headers.delete(name);
      return fetch(new Request(request, { headers }), { redirect: "manual" });
    }
    return fetch(request, {redirect:"manual"});
  }
}

export class Catalog extends DurableObject<Env> {
  async reserve(metadata: Record<string, string>): Promise<string> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const entries = await this.ctx.storage.list({ prefix: "id:" });
      const max = Number(this.env.MAX_ENVIRONMENTS ?? 3);
      if (entries.size >= max) throw new ApiError("trial_capacity_reached");
      const id = crypto.randomUUID();
      await this.ctx.storage.put(`id:${id}`, metadata);
      return id;
    });
  }
  async contains(id: string) { return await this.ctx.storage.get(`id:${id}`) !== undefined; }
  async ids() { return [...(await this.ctx.storage.list({ prefix: "id:" })).keys()].map(k => k.slice(3)); }
  async remove(id: string) { await this.ctx.storage.delete(`id:${id}`); }
  async putCredential(id: string, parsed: Omit<StoredModelCredential, "updatedAt">, ifAbsent = false) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (ifAbsent) {
        const current = await this.ctx.storage.get<StoredModelCredential>(`cred:${id}`);
        if (current) return credentialView(id, current);
      }
      const stored: StoredModelCredential = { ...parsed, updatedAt: new Date().toISOString() };
      await this.ctx.storage.put(`cred:${id}`, stored);
      return credentialView(id, stored);
    });
  }
  async getCredential(id: string): Promise<ModelCredentialView | null> {
    const stored = await this.ctx.storage.get<StoredModelCredential>(`cred:${id}`);
    return stored ? credentialView(id, stored) : null;
  }
  async listCredentials() {
    const entries = await this.ctx.storage.list<StoredModelCredential>({ prefix: "cred:" });
    return [...entries.entries()].map(([key, value]) => credentialView(key.slice(5), value));
  }
  async deleteCredential(id: string) { return this.ctx.storage.delete(`cred:${id}`); }
  async resolveOpenAiCredential(id: string, options: { forceRefresh?: boolean; priorToken?: string } = {}): Promise<ResolvedModelCredential | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const found = await this.ctx.storage.get<StoredModelCredential>(`cred:${id}`);
      if (!found) return null;
      // Another service's credential: name the service and hand out no secret. The caller refuses the request.
      if (found.service !== "openai") return { service: found.service, mode: found.mode, renewable: false };
      let stored = found as StoredModelCredential & { service: "openai"; mode: "chatgpt" | "api_key" };
      const now = Date.now();
      const shouldForce = Boolean(options.forceRefresh && stored.mode === "chatgpt" && stored.refreshToken &&
        (!options.priorToken || stored.accessToken === options.priorToken));
      if (shouldForce || needsRefresh(stored, now)) {
        try {
          stored = await refreshOpenAiToken(stored, fetch, now);
          await this.ctx.storage.put(`cred:${id}`, stored);
        } catch (error) {
          // If a proactive refresh fails while the current access token is still valid, keep using it.
          if (shouldForce || stored.expiresAt === undefined || stored.expiresAt <= now) throw error;
        }
      }
      return {
        service: stored.service,
        mode: stored.mode,
        ...(stored.accessToken ? { accessToken: stored.accessToken } : {}),
        ...(stored.apiKey ? { apiKey: stored.apiKey } : {}),
        ...(stored.accountId ? { accountId: stored.accountId } : {}),
        renewable: Boolean(stored.refreshToken),
      };
    });
  }
  /** Return only the requested service's secret. A service mismatch carries public metadata alone. */
  async resolveServiceCredential(id: string, service: "google" | "deepseek" | "github" | "anthropic"): Promise<ResolvedModelCredential | null> {
    const found = await this.ctx.storage.get<StoredModelCredential>(`cred:${id}`);
    if (!found) return null;
    const metadata = { service: found.service, mode: found.mode, renewable: false };
    if (found.service !== service) return metadata;
    return service === "github" ? { ...metadata, accessToken: found.accessToken }
      : { ...metadata, apiKey: found.apiKey, ...(found.baseUrl ? { baseUrl: found.baseUrl } : {}) };
  }
}

export class AgentSandbox extends DurableObject<Env> {
  private readonly active = new Set<{ operation: string; started: number }>();
  private changing = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(6 * 3600000));
  }
  private get container() {
    if (!this.ctx.container) throw new ApiError("container_unavailable", 503);
    return this.ctx.container;
  }
  private async record() {
    const r = await this.ctx.storage.get<RecordData>("record");
    if (!r || r.status === "missing") throw new ApiError("environment_missing", 404);
    return r;
  }
  private async enter(operation: string) {
    const r = await this.record();
    // Check and claim without an intervening await, so a lifecycle operation
    // cannot start between checking the record and starting guest I/O.
    if (this.changing || r.status !== "running" || !this.container.running)
      throw new ApiError("environment_not_running");
    const entry = { operation, started: Date.now() };
    this.active.add(entry);
    return { record: r, release: () => { this.active.delete(entry); } };
  }
  private async change<T>(fn: () => Promise<T>, allowBusy = false): Promise<T> {
    if (this.changing || (this.active.size && !allowBusy)) {
      const blockers: Record<string, { count: number; oldestMs: number }> = {};
      for (const { operation, started } of this.active) {
        const group = blockers[operation] ??= { count: 0, oldestMs: 0 };
        group.count++;
        group.oldestMs = Math.max(group.oldestMs, Date.now() - started);
      }
      console.info(JSON.stringify({ event: "environment_busy", lifecycle: this.changing, blockers }));
      throw new ApiError("environment_busy", 409, { lifecycle: this.changing, blockers });
    }
    this.changing = true;
    try { return await fn(); } finally { this.changing = false; }
  }
  private async prepareGuestAuth(r: RecordData) {
    if (!r.codexAuthUsers?.length) return;
    const id = r.modelCredentials?.openai;
    const metadata = id && await this.env.CATALOG.getByName("credentials").getCredential(id);
    if (!metadata) throw new ApiError("model_credential_missing", 409);
    // A credential of another service is never turned into a Codex login file.
    if (metadata.service !== "openai") throw new ApiError("model_credential_service_mismatch", 409);
    const placeholder = placeholderAuth(metadata);
    for (const user of r.codexAuthUsers) {
      const result = await (await this.container.exec(["node", "-e", installGuestAuth, user, placeholder])).output();
      if (result.exitCode === 75) throw new ApiError("codex_user_not_ready", 409);
      if (result.exitCode !== 0) throw new ApiError("codex_auth_install_failed", 409);
    }
  }
  private async start(r: RecordData, restore: boolean, maintenance = false) {
    if (restore && !r.snapshot) throw new ApiError("snapshot_missing");
    const usage = await this.runtimeUsage();
    if (usage.usedMs >= Number(this.env.DAILY_RUNTIME_MINUTES) * 60000) throw new ApiError("daily_runtime_limit",429);
    const readyFile = "/run/mau-network-ready-" + crypto.randomUUID();
    // The operator's own endpoint of a held Anthropic key, fixed for this start: the guest is pointed at it and the
    // egress policy admits it. A key stored for another endpoint later is refused there until the next start.
    const anthropic = r.modelCredentials?.anthropic;
    const endpoint = anthropic ? (await this.env.CATALOG.getByName("credentials").getCredential(anthropic))?.baseUrl : undefined;
    // No image fallback on an expired or missing snapshot.
    this.container.start({
      ...(restore ? { containerSnapshot: { id: r.snapshot!.id } } : { image: "cloudflare/debian-trixie" }),
      entrypoint: maintenance ? ["sh", "-c", "exec sleep infinity"]
        : ["sh", "-c", `while [ ! -f ${readyFile} ] || [ ! -f /opt/agent-environment/start.sh ]; do sleep 1; done; exec sh /opt/agent-environment/start.sh`],
      enableInternet: false,
      instance: { vcpu: 2, memoryMib: 6144, diskMb: 10000 },
      env: {...r.env,
        ...(r.modelCredentials?.github ? { GH_TOKEN: "gateway-managed" } : {}),
        NODE_EXTRA_CA_CERTS:"/etc/cloudflare/certs/cloudflare-containers-ca.crt"},
    });
    const egress = this.ctx.exports.AgentEgress({props:{...(r.modelAccounts?{modelAccounts:r.modelAccounts}:{}),...(r.modelCredentials?{modelCredentials:r.modelCredentials}:{}),...(endpoint?{modelEndpoints:{anthropic:endpoint}}:{})}});
    await this.container.interceptAllOutboundHttp(egress);
    await this.container.interceptOutboundHttps("*",egress);
    await this.container.setInactivityTimeout(6 * 3600000);
    const ready = await (await this.container.exec(["node", "--version"])).output();
    if (ready.exitCode !== 0) throw new ApiError("container_not_ready", 502);
    if(!restore) {
      const ca=await(await this.container.exec(["sh","-c","apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates"],{signal:AbortSignal.timeout(120000)})).output();
      if(ca.exitCode!==0)throw new ApiError("bootstrap_trust_failed",502);
    }
    await installAge(this.container,this.env.BACKUPS,this.env.AGE_KEY,this.env.AGE_SHA256);
    // On restore the original snapshot remains recoverable until the sanitized instance is running.
    // The guest entrypoint is still waiting for readyFile, even if the snapshot has an old Host readiness marker.
    if (restore && r.codexAuthUsers?.length) {
      try { await this.prepareGuestAuth(r); }
      catch (error) { await this.container.destroy(); throw error; }
    }
    const trust=await(await this.container.exec(["sh","-c",`cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/mau-cloudflare.crt && update-ca-certificates >/dev/null 2>&1 && touch ${readyFile}`])).output();
    if(trust.exitCode!==0)throw new ApiError("network_trust_failed",502);
    await this.ctx.storage.put("runtime", {...usage,startedAt:Date.now()});
    r.status = "running";
    if (maintenance) r.maintenance = true;
    else delete r.maintenance;
    await this.ctx.storage.put("record", r);
    await this.ctx.storage.setAlarm(Math.min(r.expires, Date.now() + 60000));
    return info(r, true);
  }
  private async pause(r: RecordData) {
    if (r.status === "paused") return info(r, false);
    if (r.status !== "running" || !this.container.running) throw new ApiError("environment_not_running");
    const sync = await (await this.container.exec(["sync"])).output();
    if (sync.exitCode !== 0) throw new ApiError("snapshot_flush_failed", 502);
    const snapshot = await this.container.snapshotContainer({ name: "agent-environment" });
    // Commit the recoverable snapshot before destroying the running instance.
    r.snapshot = { id: snapshot.id, size: snapshot.size, createdAt: Date.now() };
    await this.ctx.storage.put(`snapshot:${snapshot.id}`, r.snapshot);
    await this.ctx.storage.put("record", r);
    const usage=await this.runtimeUsage();await this.ctx.storage.put("runtime",{...usage,startedAt:0});
    await this.container.destroy();
    r.status = "paused";
    delete r.maintenance;
    await this.ctx.storage.put("record", r);
    await this.ctx.storage.deleteAlarm();
    // Export from a stopped snapshot: native Host databases can hold exclusive locks.
    // The durable snapshot is already committed, so an export failure does not undo pause.
    try { await this.backup(r); } catch { console.error(JSON.stringify({event:"agent_backup_failed",environment:r.id,ok:false})); }
    return info(r, false);
  }
  private async runtimeUsage() {
    const now=Date.now(),day=new Date(now).toISOString().slice(0,10);
    const old=await this.ctx.storage.get<{day:string;usedMs:number;startedAt:number}>("runtime");
    const usage={day,usedMs:old?.day===day?old.usedMs:0,startedAt:this.container.running?now:0};
    if(old?.startedAt&&this.container.running)usage.usedMs+=now-Math.max(old.startedAt,Date.parse(day+"T00:00:00Z"));
    await this.ctx.storage.put("runtime",usage);return usage;
  }
  private async backup(r: RecordData) {
    const last=await this.ctx.storage.get<{createdAt:number;version?:number;key:string;snapshot?:string;restoredAt?:number}>("backup");
    const rolling=this.env.BACKUP_POLICY==="rolling";
    const scope="rolling/agents/"+r.id+"/";
    let action=rolling ? maintenance(r,last,Date.now()) : "archive";
    if (rolling && last && action!=="archive") {
      try { await checkArchive(this.env.BACKUPS,scope,last.key); }
      catch { action="archive"; }
      if (action==="skip") return;
    }
    if(!rolling&&last?.version===2&&new Date(last.createdAt).toISOString().slice(0,10)===new Date().toISOString().slice(0,10))return;
    if(r.status!=="paused"||!r.snapshot||this.container.running)throw new ApiError("backup_requires_paused");
    this.container.start({containerSnapshot:{id:r.snapshot.id},entrypoint:["sh","-c","exec sleep infinity"],enableInternet:false,instance:{vcpu:2,memoryMib:6144,diskMb:10000}});
    await this.container.setInactivityTimeout(300000);
    try {
      if (action==="renew" && last) {
        // Restore within the 30-day TTL. Never start Host or export an unchanged filesystem.
        if ((await (await this.container.exec(["true"])).output()).exitCode!==0) throw Error("refresh_failed");
        await this.ctx.storage.put("backup",{...last,restoredAt:Date.now()});
        return;
      }
      await installAge(this.container,this.env.BACKUPS,this.env.AGE_KEY,this.env.AGE_SHA256);
      const saved=await archiveAgent(this.container,this.env.BACKUPS,r.id,this.env.BACKUP_RECIPIENT,rolling);
      if (rolling) await rotate(this.env.BACKUPS,this.ctx.storage,scope,saved.key,{backup:{...saved,snapshot:r.snapshot.id}});
      else await this.ctx.storage.put("backup",saved);
      console.log(JSON.stringify({event:"agent_backup_complete",environment:r.id,bytes:saved.bytes}));
    } finally {await this.container.destroy();}
  }

  /** The managed image runs its authenticated Host locally. Only a boolean leaves the guest. */
  private async hasActiveRuns() {
    const probe = `
      const token = require("node:fs").readFileSync("/home/user/.agent-host-service/token","utf8").trim();
      fetch("http://127.0.0.1:37420/v1/health", { headers: {authorization: "Bearer " + token},
        redirect: "error", signal: AbortSignal.timeout(5000) })
        .then(r => r.json()).then(r => process.exit(r.activeRuns > 0 ? 0 : 1)).catch(() => process.exit(1));
    `;
    const result = await (await this.container.exec(["node", "-e", probe], { signal: AbortSignal.timeout(15000) })).output();
    return result.exitCode === 0;
  }

  async alarm() {
    try {
      const r = await this.record();
      if (r.status !== "running" || !this.container.running) return;
      const usage=await this.runtimeUsage();
      const overBudget = usage.usedMs >= Number(this.env.DAILY_RUNTIME_MINUTES) * 60000;
      if (overBudget) r.expires = Date.now();
      if (Date.now() < r.expires || this.active.size || this.changing ||
          (!overBudget && !r.maintenance && r.metadata?.["mau-operation"] && await this.hasActiveRuns())) {
        await this.ctx.storage.setAlarm(Date.now() + 60000);
        return;
      }
      await this.change(async () => {
        if (r.maintenance || r.onTimeout === "pause") await this.pause(r);
        else {
          await this.container.destroy();
          r.status = "missing";
          await this.ctx.storage.put("record", r);
          await this.env.CATALOG.getByName("environments").remove(r.id);
        }
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === "environment_missing") return;
      // A failed save must not be mistaken for a successful pause.
      console.error(JSON.stringify({event:"environment_alarm_failed",ok:false}));
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    }
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const app = /^\/v1\/app\/[^/]+\/(\d+)(\/.*)?$/.exec(url.pathname);
      if (app) {
        const path = app[2] ?? "/";
        const operation = path === "/v1/health" ? "host_health" : path === "/v1/runtimes/inspect" ? "host_inspect"
          : path === "/v1/runtimes/discover" ? "host_discover" : /^\/v1\/runtimes\/[^/]+\/native-events$/.test(path) ? "host_events" : "app";
        const { release } = await this.enter(operation);
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        const finish = () => { request.signal.removeEventListener("abort", abort); release(); };
        const abort = () => { finish(); void reader?.cancel().catch(() => {}); };
        try {
          request.signal.throwIfAborted();
          request.signal.addEventListener("abort", abort, { once: true });
          const target = new URL(path, "http://container");
          target.search = url.search;
          const forwarded = new Request(target, request);
          forwarded.headers.delete("X-Environment-Access");
          forwarded.headers.delete("X-Environment-Control");
          const response = await this.container.getTcpPort(Number(app[1])).fetch(forwarded);
          if (!response.body) { finish(); return response; }
          reader = response.body.getReader();
          if (request.signal.aborted) { abort(); request.signal.throwIfAborted(); }
          // A client may consume exactly Content-Length and never pull the wrapper again.
          // The guest stream closing or the caller disconnecting also ends this operation.
          void reader.closed.then(finish, finish);
          const body = reader;
          return new Response(new ReadableStream({
            async pull(controller) {
              try {
                const next = await body.read();
                if (next.done) controller.close();
                else controller.enqueue(next.value);
              } catch (error) { finish(); controller.error(error); }
            },
            cancel(reason) { finish(); return body.cancel(reason); },
          }), response);
        } catch (error) { finish(); throw error; }
      }
      if (url.pathname === "/create" && request.method === "POST") {
        return await this.change(async () => {
          if (await this.ctx.storage.get("record")) throw new ApiError("already_created");
          const b = await body(request), spec = createSpec(b);
          if (!UUID.test(b.id)) throw new ApiError("invalid_id", 400);
          const r: RecordData = { ...spec, id: b.id, status: "creating", expires: Date.now() + spec.timeoutSeconds * 1000 };
          await this.ctx.storage.put("record", r);
          return json(await this.start(r, false));
        });
      }
      if (url.pathname === "/info" && request.method === "GET") {
        const r = await this.ctx.storage.get<RecordData>("record");
        return r ? json(info(r, this.container.running)) : json({ error: "environment_missing" }, 404);
      }
      if (url.pathname === "/codex-auth" && request.method === "POST") {
        const { record, release } = await this.enter("codex_auth");
        try { await this.prepareGuestAuth(record); return json({ ok: true }); }
        finally { release(); }
      }
      if(url.pathname==="/security"&&request.method==="GET")return json({version:2,egress:"model-and-package-allowlist",...await this.ctx.storage.get<RecordData>("record").then(r=>({modelServices:MODEL_SERVICES,modelAccounts:r?.modelAccounts??null,modelCredentials:r?.modelCredentials??null})),runtime:await this.runtimeUsage(),backup:await this.ctx.storage.get("backup")??null});
      if(url.pathname==="/backup"&&request.method==="POST")return this.change(async()=>{const r=await this.record();await this.backup(r);return json({ok:true});});
      if(url.pathname==="/maintenance"&&request.method==="POST")return this.change(async()=>{
        const r=await this.record();if(r.status!=="paused")return json({skipped:true});
        const last=await this.ctx.storage.get<{createdAt:number;version?:number}>("backup");
        if(this.env.BACKUP_POLICY!=="rolling"&&last?.version===2&&Date.now()-last.createdAt<20*3600000)return json({skipped:true});
        await this.backup(r);return json({ok:true});
      });
      if (url.pathname === "/destroy" && request.method === "DELETE") {
        return await this.change(async () => {
          const r = await this.ctx.storage.get<RecordData>("record");
          if (this.container.running) await this.container.destroy();
          if (r) { r.status = "missing"; r.env = {}; await this.ctx.storage.put("record", r); }
          await this.ctx.storage.deleteAlarm();
          return json({ state: "missing" });
        });
      }
      if (url.pathname === "/pause" && request.method === "POST")
        return await this.change(async () => json(await this.pause(await this.record())));
      if (url.pathname === "/resume" && request.method === "POST") {
        return await this.change(async () => {
          const r = await this.record(), b = await body(request);
          let accounts, credentials;
          try { accounts = modelAccounts(b.modelAccounts); } catch { throw new ApiError("invalid_model_accounts", 400); }
          try { credentials = modelCredentials(b.modelCredentials); } catch { throw new ApiError("invalid_model_credentials", 400); }
          if (credentials && await credentialMismatch(this.env.CATALOG.getByName("credentials"), credentials))
            throw new ApiError("model_credential_service_mismatch", 400);
          let users;
          try { users = codexAuthUsers(b.codexAuthUsers); } catch { throw new ApiError("invalid_codex_auth_users", 400); }
          const nextUsers = users ?? r.codexAuthUsers ?? [], nextKey = (credentials ?? r.modelCredentials)?.openai;
          if (nextUsers.length && !nextKey) throw new ApiError("model_credential_required", 400);
          if (r.status === "running" && this.container.running &&
              (nextKey !== r.modelCredentials?.openai || JSON.stringify(nextUsers) !== JSON.stringify(r.codexAuthUsers ?? []) ||
              (credentials && ["github", "deepseek", "anthropic"].some(service => credentials![service] !== r.modelCredentials?.[service]))))
            throw new ApiError("credential_migration_requires_pause");
          if (users) r.codexAuthUsers = users;
          r.expires = Date.now() + lifetime(b.timeoutSeconds ?? 600) * 1000;
          if (accounts && Object.keys(accounts).length) r.modelAccounts = accounts;
          else if (accounts) delete r.modelAccounts;
          if (credentials && Object.keys(credentials).length) r.modelCredentials = credentials;
          else if (credentials) delete r.modelCredentials;
          if (r.status === "running" && this.container.running) {
            // A running container keeps the services, accounts and credentials it started with; these apply from its next start.
            await this.ctx.storage.put("record", r);
            return json(info(r, true));
          }
          if (r.status !== "paused") throw new ApiError("resume_requires_paused");
          // Commit the selection before the restored container starts.
          if (accounts || credentials || users) await this.ctx.storage.put("record", r);
          return json(await this.start(r, true));
        });
      }
      if (url.pathname === "/recover" && request.method === "POST") {
        return await this.change(async () => {
          const b = await body(request);
          if (!b || typeof b !== "object" || Array.isArray(b) ||
              Object.keys(b).some(key => !["fromLatestSnapshot", "timeoutSeconds"].includes(key)))
            throw new ApiError("invalid_recovery_request", 400);
          if (b.fromLatestSnapshot !== true) throw new ApiError("snapshot_recovery_confirmation_required", 400);
          let seconds: number;
          try { seconds = lifetime(b.timeoutSeconds ?? 600); }
          catch { throw new ApiError("invalid_lifetime", 400); }
          const r = await this.record();
          if (this.container.running) throw new ApiError("recovery_requires_stopped");
          if (!["running", "unknown"].includes(r.status)) throw new ApiError("recovery_requires_failed_start");
          if (!r.snapshot) throw new ApiError("snapshot_missing");
          r.expires = Date.now() + seconds * 1000;
          return json(await this.start(r, true, true));
        });
      }
      if (url.pathname === "/timeout" && request.method === "POST") {
        const b = await body(request);
        return await this.change(async () => {
          const r = await this.record();
          r.expires = Date.now() + lifetime(b.seconds) * 1000;
          await this.ctx.storage.put("record", r);
          if (r.status === "running") await this.ctx.storage.setAlarm(Math.min(r.expires, Date.now() + 60000));
          return json({ ok: true });
        }, true);
      }
      if (url.pathname === "/exec" && request.method === "POST") return await this.execute(request);
      if (url.pathname === "/files") return await this.files(request, url);
      return json({ error: "not_found" }, 404);
    } catch (error) { return fail(error); }
  }
  private async execute(request: Request): Promise<Response> {
    const b = await body(request);
    if (!Array.isArray(b.argv) || b.argv.length === 0 || b.argv.some((s: unknown) => typeof s !== "string" || s.includes("\0")))
      throw new ApiError("invalid_argv", 400);
    const seconds = b.timeoutSeconds ?? 60;
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new ApiError("invalid_exec_timeout", 400);
    const extra = strings(b.env);
    const abort = new AbortController();
    let live = true, disconnected = false;
    const cancel = () => { if (live) abort.abort(); };
    if (request.signal.aborted) throw new ApiError("execution_aborted", 409);
    request.signal.addEventListener("abort", cancel, { once: true });
    const timer = seconds ? setTimeout(cancel, seconds * 1000) : null;
    let lease: Awaited<ReturnType<AgentSandbox["enter"]>>;
    try { lease = await this.enter("exec"); }
    catch (error) { clearTimeout(timer); request.signal.removeEventListener("abort", cancel); throw error; }
    let process;
    try {
      process = await this.container.exec(b.argv, {
        cwd: b.cwd, env: { ...lease.record.env, ...extra }, signal: abort.signal,
      });
    } catch (error) {
      lease.release(); live = false; clearTimeout(timer); request.signal.removeEventListener("abort", cancel);
      throw error;
    }
    const cleanup = () => { live = false; clearTimeout(timer); request.signal.removeEventListener("abort", cancel); };
    const exit = process.exitCode;
    void exit.then(cleanup, cleanup);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const emit = (value: unknown) => { if (!disconnected) controller.enqueue(encoder.encode(JSON.stringify(value) + "\n")); };
        const pump = async (source: ReadableStream | null | undefined, channel: string) => {
          if (!source) return;
          const reader = source.getReader();
          try { for (;;) { const part = await reader.read(); if (part.done) break; emit({ stream: channel, data: bytes64(part.value) }); } }
          finally { reader.releaseLock(); }
        };
        const run = async () => {
          try {
            await Promise.all([pump(process.stdout, "stdout"), pump(process.stderr, "stderr")]);
            emit({ exitCode: await exit });
          } catch { emit({ error: "execution_uncertain" }); }
          finally {
            cleanup(); lease.release();
            if (!disconnected) controller.close();
          }
        };
        this.ctx.waitUntil(run());
      },
      cancel: () => { disconnected = true; cancel(); },
    });
    return new Response(stream, { headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" } });
  }
  private async files(request: Request, url: URL) {
    const op = request.method === "GET" ? "read" : request.method === "PUT" ? "write" :
      request.method === "DELETE" ? "remove" : request.method === "POST" ? "list" : "";
    if (!op) throw new ApiError("method_not_allowed", 405);
    const b = op === "read" ? { path: url.searchParams.get("path") } : await body(request);
    if (typeof b.path !== "string" || !b.path.startsWith("/") || b.path.includes("\0")) throw new ApiError("invalid_path", 400);
    // Node is in the official base image. Exact bytes go through stdin/stdout,
    // never shell interpolation; this small helper has no cloud credentials.
    const helper = `
const fs=require('node:fs/promises'),p=require('node:path');
(async()=>{const chunks=[];for await(const c of process.stdin)chunks.push(c);
const b=JSON.parse(Buffer.concat(chunks).toString());const op=process.argv[1];
if(op==='write'){const bytes=Buffer.from(b.data,'base64');if(bytes.length>16777216)throw Object.assign(Error(),{code:'EFBIG'});
let path=b.path,old;try{path=await fs.realpath(path);old=await fs.stat(path);}catch(e){if(e.code!=='ENOENT')throw e;}
await fs.mkdir(p.dirname(path),{recursive:true});const tmp=path+'.upload-'+require('node:crypto').randomUUID();
try{await fs.writeFile(tmp,bytes,{flag:'wx',mode:old?old.mode&511:438});if(old)await fs.chown(tmp,old.uid,old.gid);await fs.rename(tmp,path);}
finally{await fs.rm(tmp,{force:true});}console.log('{}');}
if(op==='read'){const s=await fs.stat(b.path);if(s.size>16777216)throw Object.assign(Error(),{code:'EFBIG'});process.stdout.write(await fs.readFile(b.path));}
if(op==='remove'){await fs.rm(b.path,{recursive:true,force:true});console.log('{}');}
if(op==='list'){const out=[];async function walk(path){for(const entry of await fs.readdir(path,{withFileTypes:true})){
const name=p.join(path,entry.name);if(entry.isDirectory())await walk(name);else if(entry.isFile()){const s=await fs.stat(name);out.push({path:name,size:s.size,mtimeMs:s.mtimeMs});}
if(out.length>10000)throw Object.assign(Error(),{code:'EFBIG'});}}
let missing=false;try{await fs.stat(b.path);}catch(e){if(b.missingOk&&e.code==='ENOENT')missing=true;else throw e;}
if(!missing)await walk(b.path);console.log(JSON.stringify(out));}
})().catch(e=>{process.stderr.write(e.code||'file_operation_failed');process.exitCode=1;});`;
    const { release } = await this.enter("files");
    try {
      const input = new Blob([JSON.stringify(b)]).stream();
      const output = await (await this.container.exec(["node", "-e", helper, op], { stdin: input })).output();
      if (output.exitCode) {
        const error = new TextDecoder().decode(output.stderr);
        throw new ApiError(error === "ENOENT" ? "file_not_found" : "file_operation_failed", error === "ENOENT" ? 404 : 502);
      }
      return new Response(output.stdout, { headers: {
        "Content-Type": op === "read" ? "application/octet-stream" : "application/json",
        "Cache-Control": "no-store",
      } });
    } finally { release(); }
  }
}
