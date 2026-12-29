import { ExecutionUncertainty } from "./uncertainty.js";
import { commandOutput, validateCommand } from "./command-output.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { nativeHealth } from "./native-health.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { EnvironmentError, required } from "./errors.js";
import type {
  CreateEnvironment, EnvironmentInfo, EnvironmentProvider, EnvironmentRef, ExecOptions, FileEntry, HttpEndpoint, OutputChunk, ResumeOptions,
} from "./types.js";

export interface NativeProviderOptions {
  id: string;
  /** A private directory of this machine. The provider keeps one directory per environment in it. */
  root: string;
  /**
   * The workload of every environment: a command started in the environment's directory when the environment is
   * created or resumed, and stopped when it is paused. `{port}` in an argument is the loopback port to listen on.
   */
  command: string[];
  /** Ports `httpEndpoint` answers for. Each of them is the one port the workload was given. Default `[37420]`. */
  ports?: number[];
  /** How long a workload that was asked to stop may take before it is killed. Default 15000. */
  stopTimeoutMs?: number;
  /** Opt in to Agent Host handoff. The native Host reads host.json and token in its working directory. */
  hostVersion?: string;
}
export function createNativeProvider(options: NativeProviderOptions): EnvironmentProvider {
  return new NativeProvider(options);
}

interface Stored { template: string; metadata: Record<string, string>; env: Record<string, string>; paused: boolean }
interface Receipt { pid: number; command: string; port?: number; started?: string; version?: string; configHash?: string }
interface Workload { pid: number; port: number; owned?: { child: ChildProcess; exited: Promise<void> }; update?: boolean }
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILE_LIMIT = 16 * 1024 * 1024;
const run = promisify(execFile);
const ps = existsSync("/bin/ps") ? "/bin/ps" : "ps";

/** The comm field can itself contain spaces and closing parentheses. Field 3 is state. */
export function startTicks(stat: string) {
  const end = stat.lastIndexOf(")");
  const ticks = stat.slice(end + 1).trim().split(/\s+/)[22 - 3];
  if (end < 0 || !ticks || !/^\d+$/.test(ticks)) throw new Error("invalid_process_stat");
  return ticks;
}
export function isZombieStat(stat: string) {
  const end = stat.lastIndexOf(")");
  if (end < 0) return false;
  const state = stat.slice(end + 1).trim().split(/\s+/)[0];
  return state === "Z" || state === "X" || state === "x";
}
function strings(value: Record<string, string> = {}, code: string) {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined;
  if (!entries || entries.length > 64 || entries.some(([k, v]) => typeof v !== "string" || !k || k.length > 256 || v.length > 8192 || /[=\0]/.test(k) || v.includes("\0")))
    throw new EnvironmentError(code, "Expected at most 64 string entries whose names have no '='.");
  return Object.fromEntries(entries);
}
const freePort = () => new Promise<number>((done, fail) => {
  const probe = createServer();
  probe.once("error", fail);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
});
function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      if (isZombieStat(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    }
  }
  return true;
}
/** The workloads are this process's children and end with it. */
const children = new Set<ChildProcess>();
process.once("exit", () => { for (const child of children) child.kill("SIGTERM"); });

/**
 * Environments of the machine the provider runs on. An environment is a directory and one workload process; the
 * process has the access of the user who runs the provider, and nothing separates it from the rest of the machine.
 */
class NativeProvider implements EnvironmentProvider {
  readonly id: string;
  /** Nothing stops a local environment on its own; lifetimes are accepted and not enforced. */
  readonly capabilities = Object.freeze({
    automaticPause: false, pause: true, processMemoryResume: false, persistence: "provider-template",
  } as const);
  private readonly root: string;
  private readonly command: string[];
  private readonly ports: number[];
  private readonly stopTimeout: number;
  private readonly hostVersion?: string;
  private closing = false;
  private metadataGeneration = 0;
  private readonly destroying = new Set<string>();
  private readonly workloads = new Map<string, Workload>();
  private readonly starting = new Map<string, { intent: { repair: boolean }; promise: Promise<Workload> }>();
  /** Workloads that ended without being asked to. They are started again by a resume only. */
  private readonly ended = new Set<string>();
  private readonly uncertain: ExecutionUncertainty;
  constructor(options: NativeProviderOptions) {
    this.id = required(options.id, "id");
    if (!isAbsolute(required(options.root, "root"))) throw new EnvironmentError("invalid_argument", "root must be an absolute path.");
    this.root = options.root;
    this.uncertain = new ExecutionUncertainty(this.id, join(this.root, ".uncertain"));
    this.command = options.command;
    if (process.platform === "darwin" || process.platform === "linux") this.hostVersion = options.hostVersion;
    this.ports = [...new Set(options.ports ?? [37420])];
    this.stopTimeout = options.stopTimeoutMs ?? 15000;
    if (!Array.isArray(this.command) || !this.command.length || this.command.some(part => typeof part !== "string" || !part || part.includes("\0")))
      throw new EnvironmentError("invalid_argument", "command must be a nonempty array of strings.");
    if (!this.ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535) || !Number.isInteger(this.stopTimeout) || this.stopTimeout < 0)
      throw new EnvironmentError("invalid_argument", "ports must be TCP ports and stopTimeoutMs a whole number.");
  }
  hasUncertainExecution(id: string) { return this.uncertain.has(id); }
  resetExecutionUncertainty(id: string) { this.uncertain.delete(id); }
  private home(id: string) {
    if (!UUID.test(id)) throw new EnvironmentError("invalid_id", "Invalid native environment ID.");
    return join(this.root, id);
  }
  private directory(id: string) { return join(this.home(id), "files"); }
  private read(id: string): Stored | undefined {
    const file = join(this.home(id), "environment.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Stored : undefined;
  }
  private existing(id: string) {
    const stored = this.read(id);
    if (!stored) throw new EnvironmentError("environment_missing", "Environment does not exist.");
    return stored;
  }
  private save(id: string, stored: Stored) {
    const file = join(this.home(id), "environment.json"), temporary = `${file}.${randomUUID()}`;
    writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
    this.metadataGeneration++;
  }
  private receipt(id: string): Receipt {
    return JSON.parse(readFileSync(join(this.home(id), "workload.json"), "utf8"));
  }
  private saveReceipt(id: string, value: Receipt) {
    const file = join(this.home(id), "workload.json"), temp = file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  }
  private configHash(id: string) {
    const file = join(this.directory(id), "host.json");
    return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : undefined;
  }
  private async started(pid: number) {
    if (process.platform === "linux") {
      const [boot, stat] = await Promise.all([readFile("/proc/sys/kernel/random/boot_id", "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]);
      return `linux:${boot.trim()}:${startTicks(stat)}`;
    }
    const result = await run(ps, ["-p", String(pid), "-o", "lstart="], { env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" } });
    const time = result.stdout.trim();
    if (!time) throw Error("missing_process_start");
    return time;
  }
  private async commandMatches(pid: number, command: string) {
    return (await run(ps, ["-ww", "-p", String(pid), "-o", "command="])).stdout.trim() === command;
  }
  /** For old wall-clock receipts, require the private working directory and a stable
   * new process identity before re-stamping. Never override a mismatched Linux tick. */
  private async migrateStart(id: string, receipt: Receipt, observed: string) {
    const { pid, command, started } = receipt;
    if (started !== undefined && !/^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(started)) return false;
    const cwd = process.platform === "linux" ? await realpath(`/proc/${pid}/cwd`)
      : (await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeout: 3000 }))
        .stdout.split("\n").find(line => line.startsWith("n"))?.slice(1);
    if (!cwd || await realpath(cwd) !== await realpath(this.directory(id)) ||
        !await this.commandMatches(pid, command) || await this.started(pid) !== observed) return false;
    const current = this.receipt(id);
    if (current.pid !== pid || current.command !== command || current.started !== started) return false;
    this.saveReceipt(id, { ...current, started: observed });
    return true;
  }
  /** Never signal a reused PID or treat a failed process inspection as proof of exit. */
  private async leftover(id: string, intent?: { repair: boolean }) {
    const file = join(this.home(id), "workload.json");
    if (!existsSync(file)) return;
    const receipt = this.receipt(id);
    const { pid, command, started } = receipt;
    if (!Number.isInteger(pid) || pid <= 1 || !command) throw new EnvironmentError("workload_unavailable", "Invalid workload record.");
    if (!alive(pid)) return;
    try {
      if (process.platform !== "win32") {
        const matches = await this.commandMatches(pid, command);
        // Before handoff, receipts contained only PID and command. Preserve their stop semantics.
        if (started === undefined && receipt.version === undefined) return matches ? pid : undefined;
        const observed = await this.started(pid);
        if (matches && (started === observed || (intent?.repair && await this.migrateStart(id, receipt, observed)))) return pid;
        if (!matches && started !== observed) return;
      }
    } catch { if (!alive(pid)) return; }
    throw new EnvironmentError("workload_unavailable", "Cannot verify the previous workload.");
  }
  private async stopLeftover(id: string, expected?: number) {
    const pid = await this.leftover(id, { repair: true });
    if (expected !== undefined && pid !== expected)
      throw new EnvironmentError("workload_unavailable", "Native Host changed before recovery.");
    if (pid) {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!alive(pid) || await this.leftover(id) !== pid) break;
        try { process.kill(pid, signal); } catch { if (alive(pid)) throw new EnvironmentError("workload_unavailable", "Cannot stop the previous workload."); }
        const deadline = Date.now() + (signal === "SIGTERM" ? this.stopTimeout : 2000);
        while (alive(pid) && Date.now() < deadline) await new Promise(done => setTimeout(done, 50));
      }
      if (await this.leftover(id) === pid) throw new EnvironmentError("workload_unavailable", "The previous workload is still running.");
    }
    rmSync(join(this.home(id), "workload.json"), { force: true });
  }
  /** The last line the workload wrote, which is where a program that gives up says why. */
  private lastOutput(id: string) {
    try { return readFileSync(join(this.home(id), "workload.log"), "utf8").trim().split("\n").at(-1)?.slice(0, 300) || "no output"; }
    catch { return "no output"; }
  }
  private async start(id: string, stored: Stored, intent: { repair: boolean }): Promise<Workload> {
    if (this.hostVersion) {
      const pid = await this.leftover(id, intent);
      const known = this.workloads.get(id);
      if (known && known.pid !== pid && alive(known.pid))
        throw new EnvironmentError("workload_unavailable", "Cannot verify the current native Host.");
      if (pid && this.receipt(id).started === undefined) {
        // A pre-handoff workload cannot be adopted or receive a bearer.
        await this.stopLeftover(id, pid);
        this.workloads.delete(id);
        this.ended.delete(id);
      } else if (pid) {
        const old = this.receipt(id);
        const port = old.port;
        if (old.pid !== pid || !old.started || port === undefined || !Number.isInteger(port) || port < 1 || port > 65535)
          throw new EnvironmentError("workload_unavailable", "Could not verify the existing native Host.");
        const healthy = await nativeHealth(pid, port, join(this.directory(id), "token"));
        if (await this.leftover(id) !== pid)
          throw new EnvironmentError("workload_unavailable", "Native Host changed during verification.");
        if (healthy) {
          if (known?.pid === pid) return known;
          const update = old.version !== this.hostVersion || old.configHash !== this.configHash(id) ||
            old.command !== this.command.map(part => part.replaceAll("{port}", String(port))).join(" ");
          const adopted = { pid, port, update };
          this.workloads.set(id, adopted);
          return adopted;
        }
        // Endpoint acquisition is observational. Only an explicit resume may replace a
        // verified survivor that failed health, including one adopted earlier by this provider.
        if (!intent.repair) throw new EnvironmentError("workload_unavailable", "Existing native Host is not responding.");
        await this.stopLeftover(id, pid);
        this.workloads.delete(id);
        this.ended.delete(id);
      }
    }
    if (!this.hostVersion) await this.stopLeftover(id);
    const port = await freePort(), [command, ...args] = this.command.map(part => part.replaceAll("{port}", String(port)));
    const log = openSync(join(this.home(id), "workload.log"), "w", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command!, args, { detached: !!this.hostVersion, cwd: this.directory(id), env: { ...process.env, ...stored.env }, stdio: ["ignore", log, log], windowsHide: true });
    } finally { closeSync(log); }
    const exited = new Promise<void>(done => child.once("close", () => { children.delete(child); done(); }));
    try {
      await new Promise<void>((done, fail) => { child.once("spawn", done); child.once("error", fail); });
    } catch {
      throw new EnvironmentError("workload_unavailable", "The workload command could not be started.");
    }
    const workload = { pid: child.pid!, port, owned: { child, exited } };
    try {
      this.saveReceipt(id, { pid: workload.pid, port, command: [command, ...args].join(" "),
        ...(this.hostVersion && { version: this.hostVersion, started: await this.started(workload.pid), configHash: this.configHash(id) }) });
    } catch (error) { child.kill("SIGKILL"); await exited; throw error; }
    this.workloads.set(id, workload);
    children.add(child);
    child.unref();
    void exited.then(() => {
      if (this.workloads.get(id) !== workload) return;
      this.workloads.delete(id);
      this.ended.add(id);
    });
    return workload;
  }
  /** The workload of an environment that is not paused: the one that runs, or a new one after the provider restarted. */
  private async running(id: string, stored: Stored, repair = false) {
    if (this.closing || stored.paused) throw new EnvironmentError("environment_not_running", "Environment is not running.");
    const inFlight = this.starting.get(id);
    if (inFlight) {
      // An explicit resume may arrive while a worker is already probing the same survivor.
      if (repair) inFlight.intent.repair = true;
      return inFlight.promise;
    }
    const workload = this.workloads.get(id);
    if (workload && !(repair && this.hostVersion)) {
      if (workload.owned || alive(workload.pid)) return workload;
      this.workloads.delete(id);
      this.ended.add(id);
    }
    if (this.ended.has(id)) throw new EnvironmentError("workload_ended", "The workload ended by itself: " + this.lastOutput(id));
    const intent = { repair };
    const promise = this.start(id, stored, intent).finally(() => this.starting.delete(id));
    this.starting.set(id, { intent, promise });
    return promise;
  }
  private async stop(id: string) {
    await this.starting.get(id)?.promise.catch(() => {});
    const workload = this.workloads.get(id);
    if (!workload) return;
    this.workloads.delete(id);
    if (!workload.owned) return this.stopLeftover(id);
    const { child, exited } = workload.owned;
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), this.stopTimeout);
    await exited;
    clearTimeout(kill);
    rmSync(join(this.home(id), "workload.json"), { force: true });
  }
  async closeWorkloads(mode: "restart" | "stop") {
    this.closing = true;
    await Promise.allSettled([...this.starting.values()].map(entry => entry.promise));
    if (mode === "restart" && this.hostVersion) {
      for (const { owned } of this.workloads.values()) if (owned) children.delete(owned.child);
      this.workloads.clear();
      return;
    }
    const ids = existsSync(this.root) ? readdirSync(this.root).filter(id => UUID.test(id)) : [];
    const results = await Promise.allSettled(ids.map(async id => {
      await this.stop(id);
      await this.stopLeftover(id);
    }));
    const failed = results.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  async create(spec: CreateEnvironment): Promise<EnvironmentRef> {
    if (typeof spec.template !== "string" || !spec.template || spec.onTimeout !== undefined && !["kill", "pause"].includes(spec.onTimeout))
      throw new EnvironmentError("invalid_create", "A template name and a known timeout policy are required.");
    const stored: Stored = { template: spec.template, metadata: strings(spec.metadata, "invalid_create"), env: strings(spec.env, "invalid_create"), paused: false };
    const id = randomUUID();
    mkdirSync(this.directory(id), { recursive: true, mode: 0o700 });
    this.save(id, stored);
    try { await this.running(id, stored); }
    catch (error) { rmSync(this.home(id), { recursive: true, force: true }); throw error; }
    return { provider: this.id, id };
  }
  /**
   * Leave survivors alone on info/list. Resume or endpoint acquisition verifies them.
   */
  async info(id: string): Promise<EnvironmentInfo> {
    const stored = this.read(id);
    if (!stored) return { provider: this.id, id, state: "missing", metadata: {} };
    const found = { provider: this.id, id, template: stored.template, metadata: stored.metadata, directory: this.directory(id) };
    if (stored.paused) return { ...found, state: "paused" };
    if (!this.workloads.has(id)) {
      // Listing must remain possible even when a survivor needs explicit recovery.
      return { ...found, state: "unknown" };
    }
    const workload = this.workloads.get(id)!;
    if (!workload.owned && !alive(workload.pid)) return { ...found, state: "unknown" };
    return { ...found, state: "running", ...(workload.update && { hostUpdatePending: true }) };
  }
  async list(metadata: Record<string, string> = {}): Promise<EnvironmentInfo[]> {
    const ids = existsSync(this.root) ? readdirSync(this.root).filter(id => UUID.test(id)) : [];
    return Promise.all(ids.filter(id => { const stored = this.read(id); return stored && Object.entries(metadata).every(([k, v]) => stored.metadata[k] === v); })
      .map(id => this.info(id)));
  }
  async resume(id: string, _seconds?: number, options?: ResumeOptions) {
    const stored = { ...this.existing(id), paused: false };
    this.save(id, stored);
    this.ended.delete(id);
    await this.running(id, stored, options?.repairUnhealthyHost !== false);
    return this.info(id);
  }
  async pause(id: string) {
    if (this.hasUncertainExecution(id)) throw new EnvironmentError("execution_uncertain", "Reconcile execution before pausing.");
    this.save(id, { ...this.existing(id), paused: true });
    this.ended.delete(id);
    await this.stop(id);
    if (this.hostVersion) await this.stopLeftover(id);
  }
  async destroy(id: string) {
    if (!this.read(id)) return;
    this.destroying.add(id);
    try {
      await this.stop(id);
      await this.stopLeftover(id);
      rmSync(this.home(id), { recursive: true, force: true });
      this.ended.delete(id);
      this.uncertain.delete(id);
    } finally { this.metadataGeneration++; this.destroying.delete(id); }
  }
  async setTimeout(id: string) { this.existing(id); }
  async httpEndpoint(id: string, target: number): Promise<HttpEndpoint> {
    if (!this.ports.includes(target)) throw new EnvironmentError("port_not_published", "Add this port to the provider's ports to reach it.");
    // Do not restart a workload with a descriptor opened before a pause or destroy.
    for (;;) {
      const generation = this.metadataGeneration;
      const file = await open(join(this.home(id), "environment.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(error => {
          if (error.code === "ENOENT") throw new EnvironmentError("environment_missing", "Environment does not exist.");
          throw error;
        });
      let stored: Stored;
      try {
        if (!(await file.stat()).isFile()) throw new EnvironmentError("environment_missing", "Environment does not exist.");
        stored = JSON.parse(await file.readFile("utf8")) as Stored;
      } finally { await file.close(); }
      if (this.destroying.has(id)) throw new EnvironmentError("environment_not_running", "Environment is not running.");
      if (generation !== this.metadataGeneration) continue;
      const workload = await this.running(id, stored);
      return { url: `http://127.0.0.1:${workload.port}`, headers: {},
        ...(this.hostVersion && { hostUpdatePending: !!workload.update }) };
    }
  }
  /** Runs a command on this machine, in the environment's directory unless `cwd` names another. `node` is the provider's own. */
  async *exec(id: string, argv: string[], options: ExecOptions = {}): AsyncIterable<OutputChunk> {
    const seconds = validateCommand(argv, options);
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new EnvironmentError("invalid_path", "An absolute path is required.");
    const stored = this.existing(id);
    if (this.closing || stored.paused) throw new EnvironmentError("environment_not_running", "Environment is not running.");
    const child = spawn(argv[0] === "node" ? process.execPath : argv[0]!, argv.slice(1), { cwd: options.cwd ?? this.directory(id),
      env: { ...process.env, ...stored.env, ...strings(options.env, "invalid_argument") }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    yield* commandOutput(child, options, seconds, () => child.kill("SIGKILL"), () => this.uncertain.add(id));
  }
  /**
   * The provider reads and writes the environment's own directory only: the user's files are not its to reach. A
   * link the workload made in that directory is not followed out of it. An environment that is not running has no
   * live directory to act on.
   */
  private inside(id: string, path: string) {
    if (this.existing(id).paused) throw new EnvironmentError("environment_not_running", "Environment is not running.");
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw new EnvironmentError("invalid_path", "An absolute path is required.");
    // The root can be reached through a link itself (macOS /var, a linked home), so both sides are compared by their
    // canonical form, and the nearest existing ancestor decides where a path that does not exist yet would land.
    const directory = realpathSync(this.directory(id)), target = resolve(path);
    if (!(existsSync(target) && realpathSync(target) === directory)) {
      let present = dirname(target);
      while (!existsSync(present)) present = dirname(present);
      const real = realpathSync(present);
      if (real !== directory && !real.startsWith(directory + sep))
        throw new EnvironmentError("path_outside_environment", "The path is outside the environment's directory.");
    }
    return target;
  }
  async readFile(id: string, path: string) {
    const target = this.inside(id, path);
    let file;
    try { file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new EnvironmentError("file_not_found", "No such file in the environment.");
      throw new EnvironmentError("file_operation_failed", "File operation failed in the environment.");
    }
    try {
      if ((await file.stat()).size > FILE_LIMIT) throw new EnvironmentError("file_too_large", "Transfers are limited to 16 MiB per file.");
      return new Uint8Array(await file.readFile());
    } finally { await file.close(); }
  }
  async writeFile(id: string, path: string, data: string | Uint8Array) {
    const bytes = Buffer.from(data);
    if (bytes.length > FILE_LIMIT) throw new EnvironmentError("file_too_large", "Transfers are limited to 16 MiB per file.");
    const target = this.inside(id, path), temporary = `${target}.upload-${randomUUID()}`;
    // A whole file or none, readable by its owner: the name is replaced, never the file a link names.
    try {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
      await rename(temporary, target);
      if (this.hostVersion && target === join(this.directory(id), "ready.json")) {
        const receipt = this.receipt(id);
        if (!receipt.configHash && this.workloads.get(id)?.owned)
          this.saveReceipt(id, { ...receipt, configHash: this.configHash(id) });
      }
    } catch {
      throw new EnvironmentError("file_operation_failed", "File operation failed in the environment.", true);
    } finally { await rm(temporary, { force: true }); }
  }
  async removeFile(id: string, path: string) {
    const target = this.inside(id, path);
    if (existsSync(target) && realpathSync(target) === realpathSync(this.directory(id)))
      throw new EnvironmentError("invalid_path", "The environment's directory itself is removed by destroy.");
    await rm(target, { recursive: true, force: true });
  }
  async listFiles(id: string, path: string, missingOk = false): Promise<FileEntry[]> {
    const target = this.inside(id, path), out: FileEntry[] = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const name = join(directory, entry.name);
        if (entry.isDirectory()) await walk(name);
        else if (entry.isFile()) { const found = await stat(name); out.push({ path: name, size: found.size, mtimeMs: found.mtimeMs }); }
        if (out.length > 10000) throw new EnvironmentError("file_operation_failed", "Too many files to list.");
      }
    };
    if (!existsSync(target)) {
      if (missingOk) return out;
      throw new EnvironmentError("file_not_found", "No such file in the environment.");
    }
    await walk(target);
    return out;
  }
}
