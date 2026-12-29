export type EnvironmentState = "running" | "paused" | "missing" | "unknown";
/** Safe to persist. Credentials and SDK connection handles are deliberately absent. */
export interface EnvironmentRef { provider: string; id: string }
export interface EnvironmentInfo extends EnvironmentRef {
  state: EnvironmentState;
  template?: string;
  metadata: Record<string, string>;
  /**
   * The environment's own directory, when the provider's environments are on the machine it runs on and have no
   * filesystem of their own. The provider's file operations stay in it.
   */
  directory?: string;
  /** A surviving native Host is still serving the previous release or configuration. */
  hostUpdatePending?: boolean;
}
export type ModelCredentialInput =
  | { service: "openai"; mode: "chatgpt"; accessToken: string; refreshToken?: string; accountId?: string; clientId?: string }
  | { service: "openai"; mode: "api_key"; apiKey: string }
  | { service: "google" | "deepseek"; mode: "api_key"; apiKey: string }
  /** `baseUrl`: the operator's own Anthropic-compatible endpoint (`https://host` with an optional path prefix) the key is for, in place of the official API. */
  | { service: "anthropic"; mode: "api_key"; apiKey: string; baseUrl?: string }
  | { service: "github"; mode: "token"; accessToken: string };
export interface ModelCredentialInfo {
  id: string;
  service: ModelCredentialInput["service"];
  mode: ModelCredentialInput["mode"];
  accountId?: string;
  expiresAt?: string;
  /** The operator's own endpoint an Anthropic key is for. */
  baseUrl?: string;
  renewable: boolean;
  updatedAt: string;
}
export interface CreateEnvironment {
  /** A provider template ID; resource limits, image and volumes live in that template. */
  template: string;
  timeoutSeconds?: number;
  onTimeout?: "kill" | "pause";
  env?: Record<string, string>;
  metadata?: Record<string, string>;
  /** Per model service, the accounts the environment's requests must belong to, e.g. `{ openai: ["<account id>"] }`. */
  modelAccounts?: Record<string, string[]>;
  /**
   * Per service, the gateway-held credential ID injected on outbound requests, e.g.
   * `{ openai: "codex-main", google: "gemini-main" }`. An ID of another service's credential is refused.
   */
  modelCredentials?: Record<string, string>;
  /** Guest login names whose Codex configuration must be sanitized before restoring a snapshot. */
  codexAuthUsers?: string[];
}
/** What a resume may change; an omitted field keeps what the provider has stored. An empty `modelAccounts` or `modelCredentials` removes it. */
export type ResumeOptions = Pick<CreateEnvironment, "modelAccounts" | "modelCredentials" | "codexAuthUsers"> & {
  /** Automatic reconciliation must not replace a surviving unresponsive native Host. */
  repairUnhealthyHost?: boolean;
};
export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** 0 disables the command timeout; omission uses the SDK default. */
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onExit?: (result: { exitCode: number | null; signal?: string }) => void;
}
export interface OutputChunk { stream: "stdout" | "stderr"; text: string; bytes?: Uint8Array }
/** Ephemeral server-side connection details. Never return headers to end users. */
export interface HttpEndpoint { url: string; headers: Record<string, string>; hostUpdatePending?: boolean }
export interface FileEntry { path: string; size: number; mtimeMs: number }
export interface ProviderCapabilities {
  automaticPause: boolean;
  pause: true;
  /** Restart processes after resume. This API makes no memory-resume promise. */
  processMemoryResume: false;
  persistence: "provider-template";
}
export interface EnvironmentProvider {
  /** Transfer native workloads to the next coordinator, or explicitly stop them without deleting their files. */
  closeWorkloads?(mode: "restart" | "stop"): Promise<void>;
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  create(request: CreateEnvironment): Promise<EnvironmentRef>;
  info(id: string): Promise<EnvironmentInfo>;
  list(metadata?: Record<string, string>): Promise<EnvironmentInfo[]>;
  resume(id: string, timeoutSeconds?: number, options?: ResumeOptions): Promise<EnvironmentInfo>;
  pause(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
  setTimeout(id: string, seconds: number): Promise<void>;
  exec(id: string, argv: string[], options?: ExecOptions): AsyncIterable<OutputChunk>;
  httpEndpoint(id: string, port: number): Promise<HttpEndpoint>;
  readFile(id: string, path: string): Promise<Uint8Array>;
  writeFile(id: string, path: string, data: string | Uint8Array): Promise<void>;
  removeFile(id: string, path: string): Promise<void>;
  listFiles(id: string, path: string, missingOk?: boolean): Promise<FileEntry[]>;
  /** Optional gateway-managed model credential store, keeping real tokens outside the sandbox. */
  getModelCredential?(id: string): Promise<ModelCredentialInfo | null>;
  prepareCodexAuth?(id: string): Promise<void>;
  putModelCredential?(id: string, input: ModelCredentialInput, options?: { ifAbsent?: boolean }): Promise<ModelCredentialInfo>;
  deleteModelCredential?(id: string): Promise<void>;
  hasUncertainExecution(id: string): boolean;
  resetExecutionUncertainty(id: string): void;
}
