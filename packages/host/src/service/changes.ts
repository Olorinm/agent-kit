import { randomUUID } from "node:crypto";

class Scope {
  version = 0;
  nativeVersion = 0;
  workVersion = 0;
  readonly nativeVersions = new Map<string, number>();
  timer?: NodeJS.Timeout;
  readonly waiting = new Set<() => void>();
  notify(stream = false, nativeRuntime?: string) {
    if (nativeRuntime) this.nativeVersions.set(nativeRuntime, ++this.nativeVersion);
    else this.workVersion++;
    if (stream) {
      this.timer ??= setTimeout(() => this.flush(), 100).unref();
      return;
    }
    this.flush();
  }
  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.version++;
    for (const finish of this.waiting) finish();
  }
}

/** One cursor for the owner, isolated cursors for runtime-scoped links. No payloads. */
export class HostChanges {
  private readonly epoch = randomUUID();
  private readonly owner = new Scope();
  private readonly links = new Map<string, Scope>();
  private closed = false;
  private scope(runtime?: string) {
    if (!runtime) return this.owner;
    let scope = this.links.get(runtime);
    if (!scope) this.links.set(runtime, scope = new Scope());
    return scope;
  }
  notify(runtime: string, stream = false, native = false) {
    if (this.closed) return;
    this.owner.notify(stream, native ? runtime : undefined);
    if (!native) this.scope(runtime).notify(stream);
  }
  async wait(runtime: string | undefined, epoch: string | null, after: number, ms: number, signal?: AbortSignal) {
    const scope = this.scope(runtime);
    // Check and subscribe synchronously. A different process epoch always returns a fresh snapshot.
    if (!this.closed && !signal?.aborted && epoch === this.epoch && after === scope.version && ms) {
      if (scope.waiting.size >= 256) throw new Error("too_many_change_waiters");
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          scope.waiting.delete(finish);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, ms).unref();
        signal?.addEventListener("abort", finish, { once: true });
        scope.waiting.add(finish);
      });
    }
    return { epoch: this.epoch, version: scope.version, ...(!runtime && {
      workVersion: scope.workVersion, nativeVersion: scope.nativeVersion, nativeVersions: Object.fromEntries(scope.nativeVersions),
    }) };
  }
  close() {
    this.closed = true;
    for (const scope of [this.owner, ...this.links.values()]) {
      clearTimeout(scope.timer);
      for (const finish of scope.waiting) finish();
    }
  }
}
