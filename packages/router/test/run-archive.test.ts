import { afterEach, expect, it, vi } from "vitest";
import { DurableStore } from "../src/communication/store.js";
import { CliWork, WorkError } from "../src/execution/work.js";
import { RunObservation } from "../src/execution/observation.js";
import { runArchive } from "../src/execution/run-archive.js";
import { ChannelHttpError } from "../src/http.js";
import type { HostPort } from "../src/execution/host.js";

const close: DurableStore[] = [];
afterEach(() => { for (const store of close.splice(0)) store.close(); });

function fixture(legacy = true) {
  const store = new DurableStore(":memory:", "history");
  close.push(store);
  const binding = { claimId: "c", taskId: "t", contextId: "ctx", sessionId: "s", phase: "finished", runId: "r" };
  store.set("communication_runs", "c", binding);
  store.set("execution_sessions", "ctx", { sessionId: "s", runtimeId: "native" });
  const run = { id: "r", sessionId: "s", runtimeId: "native", status: "completed", answer: "delivered" };
  const call = { id: "choice", runId: "r", kind: "interaction", name: "approval", input: {}, status: "completed", deadlineAt: "2026-10-30T00:00:00Z" };
  const event = (sequence: number) => ({ sequence, event: { runId: "r", type: "native.tool", text: "data" } });
  const archive = { runId: "r", run, calls: [call], events: [event(1), event(2)], historyTruncated: true, contentTruncated: false };
  if (legacy) store.set("communication_run_archives", "c", archive);
  const host = {
    get: vi.fn(async () => run),
    calls: vi.fn(async () => [call]),
    events: vi.fn(async () => ({ events: [event(10)], cursor: 10, hasMore: false, historyTruncated: false, liveGap: true })),
  };
  const reader = new RunObservation(store, new CliWork(store), host as unknown as HostPort);
  return { reader, store, host, binding, archive, run, event };
}

it("reads the complete terminal Host history without creating a Router copy or dispatching calls", async () => {
  const { reader, store, host, event } = fixture(false);
  const huge = { ...event(10), event: { ...event(10).event, text: "x".repeat(2_200_000) } };
  host.events.mockResolvedValue({ events: [huge], cursor: 10, hasMore: false, historyTruncated: false, liveGap: true });
  expect((await reader.run("c")).calls).toHaveLength(1);
  const page = await reader.events("c");
  expect(page.events).toEqual([huge]);
  expect(page).toMatchObject({ cursor: 10, historyTruncated: false, liveGap: true, historySource: "host" });
  expect(host.get).toHaveBeenCalledWith("r", { readOnly: true });
  expect(host.calls).toHaveBeenCalledWith("r", { readOnly: true });
  expect(runArchive(store, "c")).toBeUndefined();
  host.get.mockRejectedValue(new WorkError("environment_not_ready", 409));
  await expect(reader.run("c")).rejects.toThrow("environment_not_ready");
});

it("prefers Host history and preserves an existing copy as a scoped fallback without mixing cursors", async () => {
  const { reader, store, host, archive, event } = fixture();
  expect((await reader.events("c")).events).toEqual([event(10)]);
  host.get.mockRejectedValueOnce(new ChannelHttpError(409, "environment_not_ready"))
    .mockRejectedValueOnce(new ChannelHttpError(503, "host_offline"))
    .mockRejectedValueOnce(new WorkError("environment_not_ready"));
  await expect(reader.events("c", 10, 1, "host")).rejects.toThrow("environment_not_ready");
  expect((await reader.run("c")).run.answer).toBe("delivered");
  expect(await reader.events("c", 0, 1)).toMatchObject({ historySource: "archive", cursor: 1, hasMore: true, historyTruncated: true });
  expect(await reader.events("c", 1, 1, "archive")).toMatchObject({ events: [event(2)], hasMore: false });
  host.get.mockRejectedValueOnce(new TypeError("fetch failed"));
  expect((await reader.events("c")).historySource).toBe("archive");
  expect(runArchive(store, "c")).toEqual(archive);
});

it("does not fall back on access errors or expose a stale or foreign run", async () => {
  const { reader, host, store, run, archive, binding } = fixture();
  host.get.mockResolvedValueOnce({ ...run, sessionId: "other" });
  await expect(reader.run("c")).rejects.toThrow("host_run_scope_mismatch");
  host.get.mockRejectedValueOnce(new ChannelHttpError(403, "forbidden"));
  await expect(reader.events("c")).rejects.toThrow("forbidden");
  store.set("communication_run_archives", "c", { ...archive, run: { ...run, runtimeId: "other" } });
  await expect(reader.events("c", 0, 1, "archive")).rejects.toThrow("host_run_scope_mismatch");
  store.set("communication_run_archives", "c", { ...archive, events: [{ sequence: 1, event: { runId: "other" } }] });
  await expect(reader.events("c", 0, 1, "archive")).rejects.toThrow("host_run_scope_mismatch");
  store.set("communication_runs", "c", { ...binding, phase: "running" });
  await expect(reader.events("c", 0, 1, "archive")).rejects.toThrow("run_archive_unavailable");
  host.get.mockRejectedValue(new WorkError("environment_not_ready", 409));
  await expect(reader.run("c")).rejects.toThrow("environment_not_ready");
});

it.each([
  ["get", new TypeError("fetch failed"), "host_unavailable", 503],
  ["get", new DOMException("timeout", "TimeoutError"), "host_unavailable", 503],
  ["calls", new ChannelHttpError(500, "sensitive details"), "host_unavailable", 503],
  ["events", new ChannelHttpError(502, "host_link_interrupted"), "host_unavailable", 503],
  ["get", new ChannelHttpError(503, "host_offline"), "host_unavailable", 503],
  ["events", new ChannelHttpError(504, "host_link_timeout"), "host_unavailable", 503],
  ["calls", new ChannelHttpError(429, "busy"), "rate_limited", 429],
  ["get", new ChannelHttpError(401, "bad_token"), "forbidden", 403],
  ["events", new Error("invalid_host_event_cursor"), "invalid_response", 502],
  ["calls", new Error("secret"), "operation_failed", 500],
] as const)("classifies %s errors without exposing upstream messages", async (stage, error, message, status) => {
  const { reader, store, host, binding } = fixture();
  store.set("communication_runs", "c", { ...binding, phase: "running" });
  host[stage].mockRejectedValueOnce(error);
  await expect(stage === "events" ? reader.events("c") : reader.run("c")).rejects.toMatchObject({ message, status, stage });
});

it("does not broaden finished-history fallback to arbitrary Host failures", async () => {
  const { reader, host } = fixture();
  host.get.mockRejectedValueOnce(new ChannelHttpError(500, "unknown"));
  await expect(reader.run("c")).rejects.toMatchObject({ message: "host_unavailable" });
  host.events.mockRejectedValueOnce(new ChannelHttpError(503, "host_offline"));
  await expect(reader.events("c", 10, 1, "host")).rejects.toMatchObject({ message: "host_unavailable" });
});
