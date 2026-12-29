import { expect, it, vi } from "vitest";
import { HostChanges } from "../src/execution/changes.js";

it("shares a wait, transfers credentials when the source leaves and ignores its late response", async () => {
  const changes = new HostChanges();
  function client() {
    const calls: Array<{ path: string; signal: AbortSignal; resolve(value: unknown): void }> = [];
    const wake = vi.fn();
    const http = { baseUrl: "http://localhost", request(path: string, options?: { signal?: AbortSignal }) {
      return new Promise(resolve => calls.push({ path, signal: options!.signal!, resolve }));
    } };
    return { calls, wake, http };
  }
  const a = client(), b = client(), c = client();
  const closeA = changes.subscribe("shared", a), closeB = changes.subscribe("shared", b), closeC = changes.subscribe("separate", c);
  expect(a.calls).toHaveLength(1);
  expect(b.calls).toHaveLength(0);
  expect(c.calls).toHaveLength(1);
  const cursor = { epoch: "process", version: 5, nativeVersion: 2 };
  a.calls[0]!.resolve(cursor);
  await Promise.resolve();
  expect(a.wake.mock.calls).toEqual([[true]]);
  expect(b.wake.mock.calls).toEqual([[true]]);
  expect(c.wake).not.toHaveBeenCalled();
  expect(a.calls[1]!.path).toContain("after=5");
  a.calls[1]!.resolve({ ...cursor, version: 6 });
  await Promise.resolve();
  expect(b.wake.mock.calls).toEqual([[true], [false]]);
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
