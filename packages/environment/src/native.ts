import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { EnvironmentError, required } from "./errors.js";
import type {
  CreateEnvironment, EnvironmentInfo, EnvironmentProvider, EnvironmentRef, ExecOptions, FileEntry, HttpEndpoint, OutputChunk,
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
}
export function createNativeProvider(options: NativeProviderOptions): EnvironmentProvider {
  return new NativeProvider(options);
}

interface Stored { template: string; metadata: Record<string, string>; env: Record<string, string>; paused: boolean }
interface Workload { child: ChildProcess; port: number; exited: Promise<void> }
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILE_LIMIT = 16 * 1024 * 1024;
const run = promisify(execFile);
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
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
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
  private readonly workloads = new Map<string, Workload>();
  private readonly starting = new Map<string, Promise<Workload>>();
  /** Workloads that ended without being asked to. They are started again by a resume only. */
  private readonly ended = new Set<string>();
  private readonly uncertain = new Set<string>();
  constructor(options: NativeProviderOptions) {
    this.id = required(options.id, "id");
    if (!isAbsolute(required(options.root, "root"))) throw new EnvironmentError("invalid_argument", "root must be an absolute path.");
    this.root = options.root;
    this.command = options.command;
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
  }
  /** A workload a provider that was killed has left behind holds the environment's state. It is stopped first. */
  private async stopLeftover(id: string) {
    const file = join(this.home(id), "workload.json");
    if (!existsSync(file)) return;
    try {
      const { pid, command } = JSON.parse(readFileSync(file, "utf8")) as { pid: number; command: string };
      // The process ID may have gone to another program since: only the same command line is ours.
      if (Number.isInteger(pid) && alive(pid) && process.platform !== "win32"
        && (await run(existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-p", String(pid), "-o", "command="])).stdout.trim() === command) {
        process.kill(pid, "SIGTERM");
        for (const deadline = Date.now() + this.stopTimeout; alive(pid) && Date.now() < deadline;) await new Promise(done => setTimeout(done, 50));
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
    } catch { /* Not ours, or already gone. */ }
    rmSync(file, { force: true });
  }
  /** The last line the workload wrote, which is where a program that gives up says why. */
  private lastOutput(id: string) {
    try { return readFileSync(join(this.home(id), "workload.log"), "utf8").trim().split("\n").at(-1)?.slice(0, 300) || "no output"; }
    catch { return "no output"; }
  }
  private async start(id: string, stored: Stored): Promise<Workload> {
    await this.stopLeftover(id);
    const port = await freePort(), [command, ...args] = this.command.map(part => part.replaceAll("{port}", String(port)));
    const log = openSync(join(this.home(id), "workload.log"), "w", 0o600);
    let child: ChildProcess;
    try {
      child = spawn(command!, args, { cwd: this.directory(id), env: { ...process.env, ...stored.env }, stdio: ["ignore", log, log], windowsHide: true });
    } finally { closeSync(log); }
    const exited = new Promise<void>(done => child.once("close", () => { children.delete(child); done(); }));
    try {
      await new Promise<void>((done, fail) => { child.once("spawn", done); child.once("error", fail); });
    } catch {
      throw new EnvironmentError("workload_unavailable", "The workload command could not be started.");
    }
    const workload = { child, port, exited };
    writeFileSync(join(this.home(id), "workload.json"), JSON.stringify({ pid: child.pid, command: [command, ...args].join(" ") }), { mode: 0o600 });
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
  private async running(id: string, stored: Stored) {
    if (stored.paused) throw new EnvironmentError("environment_not_running", "Environment is not running.");
    const workload = this.workloads.get(id);
    if (workload) return workload;
    if (this.ended.has(id)) throw new EnvironmentError("workload_ended", "The workload ended by itself: " + this.lastOutput(id));
    let pending = this.starting.get(id);
    if (!pending) {
      pending = this.start(id, stored).finally(() => this.starting.delete(id));
      this.starting.set(id, pending);
    }
    return pending;
  }
  private async stop(id: string) {
    await this.starting.get(id)?.catch(() => {});
    const workload = this.workloads.get(id);
    if (!workload) return;
    this.workloads.delete(id);
    workload.child.kill("SIGTERM");
    const kill = setTimeout(() => workload.child.kill("SIGKILL"), this.stopTimeout);
    await workload.exited;
    clearTimeout(kill);
    rmSync(join(this.home(id), "workload.json"), { force: true });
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
   * `running` is a workload process that is alive. An environment that is not paused and has none, because the
   * provider started again, gets one here. One whose workload ended by itself is `unknown` until it is resumed.
   */
  async info(id: string): Promise<EnvironmentInfo> {
    const stored = this.read(id);
    if (!stored) return { provider: this.id, id, state: "missing", metadata: {} };
    const found = { provider: this.id, id, template: stored.template, metadata: stored.metadata, directory: this.directory(id) };
    if (stored.paused) return { ...found, state: "paused" };
    try { await this.running(id, stored); } catch { return { ...found, state: "unknown" }; }
    return { ...found, state: "running" };
  }
  async list(metadata: Record<string, string> = {}): Promise<EnvironmentInfo[]> {
    const ids = existsSync(this.root) ? readdirSync(this.root).filter(id => UUID.test(id)) : [];
    return Promise.all(ids.filter(id => { const stored = this.read(id); return stored && Object.entries(metadata).every(([k, v]) => stored.metadata[k] === v); })
      .map(id => this.info(id)));
  }
  async resume(id: string) {
    const stored = { ...this.existing(id), paused: false };
    this.save(id, stored);
    this.ended.delete(id);
    await this.running(id, stored);
    return this.info(id);
  }
  async pause(id: string) {
    if (this.hasUncertainExecution(id)) throw new EnvironmentError("execution_uncertain", "Reconcile execution before pausing.");
    this.save(id, { ...this.existing(id), paused: true });
    this.ended.delete(id);
    await this.stop(id);
  }
  async destroy(id: string) {
    if (!this.read(id)) return;
    await this.stop(id);
    await this.stopLeftover(id);
    rmSync(this.home(id), { recursive: true, force: true });
    this.ended.delete(id);
    this.uncertain.delete(id);
  }
  async setTimeout(id: string) { this.existing(id); }
  async httpEndpoint(id: string, target: number): Promise<HttpEndpoint> {
    if (!this.ports.includes(target)) throw new EnvironmentError("port_not_published", "Add this port to the provider's ports to reach it.");
    // The port is chosen at every start, so the address is read each time.
    return { url: `http://127.0.0.1:${(await this.running(id, this.existing(id))).port}`, headers: {} };
  }
  /** Runs a command on this machine, in the environment's directory unless `cwd` names another. `node` is the provider's own. */
  async *exec(id: string, argv: string[], options: ExecOptions = {}): AsyncIterable<OutputChunk> {
    if (options.signal?.aborted) throw new EnvironmentError("execution_aborted", "Execution was cancelled before starting.");
    if (!Array.isArray(argv) || !argv.length || argv.some(x => typeof x !== "string" || x.includes("\0")))
      throw new EnvironmentError("invalid_argv", "A command is a nonempty array of strings.");
    const seconds = options.timeoutSeconds ?? 60;
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new EnvironmentError("invalid_exec_timeout", "Command timeout must be between 0 and 86400 seconds.");
    if (options.cwd !== undefined && !isAbsolute(options.cwd)) throw new EnvironmentError("invalid_path", "An absolute path is required.");
    const stored = this.existing(id);
    if (stored.paused) throw new EnvironmentError("environment_not_running", "Environment is not running.");
    let observedExit = false, closed: { code: number | null } | undefined, cancelled = false, wake = () => {};
    const queue: OutputChunk[] = [];
    const decoders = { stdout: new TextDecoder("utf-8", { ignoreBOM: true }), stderr: new TextDecoder("utf-8", { ignoreBOM: true }) };
    const child = spawn(argv[0] === "node" ? process.execPath : argv[0]!, argv.slice(1), { cwd: options.cwd ?? this.directory(id),
      env: { ...process.env, ...stored.env, ...strings(options.env, "invalid_argument") }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    for (const stream of ["stdout", "stderr"] as const) child[stream].on("data", (bytes: Buffer) => {
      queue.push({ stream, bytes: new Uint8Array(bytes), text: decoders[stream].decode(bytes, { stream: true }) }); wake();
    });
    child.once("error", () => { closed ??= { code: null }; wake(); });
    child.once("close", code => { closed ??= { code }; wake(); });
    const cancel = () => { if (!cancelled && !closed) { cancelled = true; child.kill("SIGKILL"); } };
    const timer = seconds ? setTimeout(cancel, seconds * 1000) : undefined;
    options.signal?.addEventListener("abort", cancel, { once: true });
    try {
      for (;;) {
        while (queue.length) yield queue.shift()!;
        if (closed) break;
        await new Promise<void>(done => { wake = done; });
      }
      // A cancelled or timed out command, or one that could not be started, leaves no exit status to trust.
      if (cancelled || closed.code === null) throw new EnvironmentError("execution_uncertain", "No confirmed command completion; reconcile before retrying.", true);
      for (const stream of ["stdout", "stderr"] as const) {
        const text = decoders[stream].decode();
        if (text) yield { stream, text };
      }
      observedExit = true;
      options.onExit?.({ exitCode: closed.code });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      if (!observedExit) { this.uncertain.add(id); cancel(); }
    }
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
