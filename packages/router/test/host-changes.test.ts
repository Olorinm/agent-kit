import { expect, it, vi } from "vitest";
import { HostChanges } from "../src/execution/changes.js";

it("shares a wait, transfers credentials when the source leaves and ignores its late response", async () => {
  const changes = new HostChanges();
  function client(runtimeId: string) {
    const calls: Array<{ path: string; signal: AbortSignal; resolve(value: unknown): void }> = [];
    const wake = vi.fn();
    const http = { baseUrl: "http://localhost", request(path: string, options?: { signal?: AbortSignal }) {
      return new Promise(resolve => calls.push({ path, signal: options!.signal!, resolve }));
    } };
    return { calls, wake, http, runtimeId, native: vi.fn() };
  }
  const a = client("a"), b = client("b"), c = client("a");
  const closeA = changes.subscribe("shared", a), closeB = changes.subscribe("shared", b), closeC = changes.subscribe("separate", c);
  expect(a.calls).toHaveLength(1);
  expect(b.calls).toHaveLength(0);
  expect(c.calls).toHaveLength(1);
  const cursor = { epoch: "process", version: 5, nativeVersion: 2 };
  a.calls[0]!.resolve(cursor);
  await Promise.resolve();
  expect(a.wake).toHaveBeenCalledOnce();
  expect(b.wake).toHaveBeenCalledOnce();
  expect(a.native).toHaveBeenCalledOnce();
  expect(b.native).toHaveBeenCalledOnce();
  expect(c.wake).not.toHaveBeenCalled();
  expect(a.calls[1]!.path).toContain("after=5");
  a.calls[1]!.resolve({ ...cursor, version: 6 });
  await Promise.resolve();
  expect(b.wake).toHaveBeenCalledTimes(2);
  expect(b.native).toHaveBeenCalledOnce();
  closeA();
  expect(a.calls[2]!.signal.aborted).toBe(true);
  expect(b.calls).toHaveLength(1);
  a.calls[2]!.resolve({ ...cursor, version: 7 });
  await Promise.resolve();
  expect(b.wake).toHaveBeenCalledTimes(2);
  closeB();
  closeC();
  expect(b.calls[0]!.signal.aborted).toBe(true);
  expect(c.calls[0]!.signal.aborted).toBe(true);
});


it("routes native-only changes to that runtime without waking any shared worker, including after mixed batches", async () => {
  const changes = new HostChanges();
  const replies: ((value: unknown) => void)[] = [];
  const http = { baseUrl: "http://localhost", request: () => new Promise(resolve => replies.push(resolve)) };
  const member = (runtimeId: string) => ({ http, runtimeId, wake: vi.fn(), native: vi.fn() });
  const a = member("a"), b = member("b");
  const closeA = changes.subscribe("one", a), closeB = changes.subscribe("one", b);
  try {
    const emit = async (version: number, workVersion: number, nativeVersions: Record<string, number>) => {
      replies.shift()!({ epoch: "e", version, workVersion, nativeVersion: version, nativeVersions });
      await Promise.resolve();
    };
    await emit(0, 0, {});
    for (const m of [a, b]) { m.wake.mockClear(); m.native.mockClear(); }
    await emit(1, 0, { a: 1 });
    expect(a.native).toHaveBeenCalledOnce();
    expect(b.native).not.toHaveBeenCalled();
    expect(a.wake).not.toHaveBeenCalled();
    expect(b.wake).not.toHaveBeenCalled();
    await emit(2, 1, { a: 1, b: 2 });
    expect(a.native).toHaveBeenCalledOnce();
    expect(b.native).toHaveBeenCalledOnce();
    expect(a.wake).toHaveBeenCalledOnce();
    expect(b.wake).toHaveBeenCalledOnce();
  } finally { closeB(); closeA(); }
});
