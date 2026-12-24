import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedService, createManagedApp, type ServiceConfig } from "../src/service/managed.js";
import { CommunicationCore } from "../src/communication/core.js";
import type { ChannelAdapter, ChannelContext, ChannelMessage, ReplyRoute } from "../src/communication/types.js";
import { AgentLedger, legacySession } from "../src/ledger/ledger.js";
import { personId } from "../src/ledger/registry.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const owner = "@alice:example.test", other = "@bob:example.test", root = "/_agent-router/v1";
class Adapter implements ChannelAdapter {
  readonly kind = "feishu"; readonly retrySafe = true; context!: ChannelContext;
  async start(context: ChannelContext) { this.context = context; }
  async stop() {}
  async send(_route: ReplyRoute, _text: string, key: string) { return { externalId: `sent-${key}` }; }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function setup(overrides: Partial<ServiceConfig> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "ledger-web-"));
  cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
  const cores = new Map<string, CommunicationCore>();
  const service = new ManagedService({ serverName: "example.test", publicUrl: "https://example.test/_agent-router/v1",
    stateDir, ...overrides }, {
    authenticate: async (token) => { if (token === "alice") return owner; if (token === "bob") return other; throw new Error("bad_credentials"); },
    configure: async (agent, runtime) => {
      const core = new CommunicationCore(agent.id, runtime.store, runtime.work);
      core.ownerPersonId = personId(agent.owner);
      core.register({ id: "feishu", ownerAddresses: ["ou_owner"] }, new Adapter());
      cores.set(agent.id, core);
      return { start: () => core.start(), stop: () => core.stop(), status: () => ({}), resolve: async () => {}, reconcile: async () => {}, closeUnknown: async () => {} };
    } });
  cleanup.push(() => service.close());
  const server = createManagedApp(service).listen(0, "127.0.0.1");
  server.on("upgrade", (req, socket, head) => { if (!service.web?.upgrade(req, socket, head)) socket.destroy(); });
  await new Promise<void>((r) => server.once("listening", r));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
  async function api(path: string, token = "alice", method = "GET", body?: unknown) {
    const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any };
  }
  const agent = await service.create(owner, "helper");
  const core = cores.get(agent.id)!, ledger = AgentLedger.open((await service.runtime(agent.id)).store);
  const message = (id: string, text = `text-${id}`): ChannelMessage => ({ externalId: id, sender: "ou_owner", scope: "direct", threadId: "oc_chat", text,
    reply: { target: "oc_chat", messageId: id, data: {} } });
  return { service, api, agent, core, ledger, message, port };
}
const enc = encodeURIComponent;

describe("owner history API", () => {
  it("commits linked markers before notifying, rolls back together and ignores missing or replaced targets", async () => {
    const { service, agent, ledger } = await setup(), hub = service.hubs.hub(owner), reader = personId(owner);
    const report = (sessionKey: string) => {
      ledger.ensureSession(sessionKey, "delegation", sessionKey);
      const turnId = "turn-" + sessionKey;
      const input = ledger.append(sessionKey, { kind: "message", role: "user", senderType: "system", senderId: "work", turnId, body: {} }).event;
      ledger.ensureTurn({ sessionKey, turnId, admission: "delegation", originEventId: input.eventId });
      const reply = ledger.append(sessionKey, { kind: "message", role: "assistant", senderType: "agent", senderId: agent.id, turnId, body: { text: "done" } }).event;
      ledger.turnState(turnId, "completed", { finalEventId: reply.eventId });
      return { chatId: `obs:${agent.id}:${sessionKey}`, agentId: agent.id, sessionId: sessionKey, finalEventId: reply.eventId, seq: reply.seq };
    };
    const source = report("source"), target = report("target"), stale = report("old");
    ledger.atomic(() => ledger.purge(stale.sessionId));
    const frames: unknown[] = [];
    hub.sockets.add({ personId: reader, index: false, subscriptions: new Map(), send(frame) {
      expect(hub.store.db.isTransaction).toBe(false);
      expect(hub.readSeq(target.chatId, reader)).toBe(target.seq);
      frames.push(frame);
    } });
    hub.store.db.exec(`CREATE TEMP TRIGGER reject_target BEFORE INSERT ON hub_read_markers
      WHEN NEW.chat_id LIKE '%:target' BEGIN SELECT RAISE(ABORT,'test_failure'); END`);
    expect(() => hub.read(source.chatId, reader, source.seq, () => [target])).toThrow("test_failure");
    expect(hub.readSeq(source.chatId, reader)).toBe(0);
    expect(frames).toHaveLength(0);
    hub.store.db.exec("DROP TRIGGER reject_target");
    const result = hub.read(source.chatId, reader, source.seq, () => [stale, { ...target, sessionId: "missing" },
      { ...target, agentId: "foreign" }, target, target]);
    expect(result.linked).toEqual([{ chatId: target.chatId, readSeq: target.seq, lastSeq: target.seq + 1, generation: 1, unread: 0 }]);
    expect(frames).toHaveLength(2);
    expect(hub.readSeq(stale.chatId, reader)).toBe(0);
  });
  it("serves the merged owner DM from the ledger with paging, catch-up and reset", async () => {
    const t = await setup(), chatId = `dm:${t.agent.id}`, session = legacySession(t.agent.id, "owner-main");
    for (const id of ["m1", "m2", "m3"]) t.core.receive("feishu", t.message(id));
    t.ledger.atomic(() => t.ledger.append(session, { kind: "message", role: "assistant", senderType: "agent", senderId: t.agent.id, body: { text: "回复", final: true, channel: "feishu" } }));
    await tick();
    const me = await t.api(`${root}/web/me`);
    expect(me.data).toMatchObject({ person: { id: personId(owner), name: "alice" }, ownerId: owner, limits: { textBytes: 1_000_000 } });
    expect(me.data.identities.map((item: any) => [item.provider, item.subject])).toContainEqual(["account", owner]);
    const chats = await t.api(`${root}/web/chats`);
    expect(chats.data.data).toMatchObject([{ chatId, kind: "dm", title: "helper", agentIds: [t.agent.id], readOnly: false, lastSeq: 4, generation: 1,
      readSeq: 0, unread: 1, lastEvent: { preview: "回复", sender: { type: "agent", name: "helper" } } }]);
    const latest = await t.api(`${root}/web/chats/${enc(chatId)}/events?limit=2`);
    expect(latest.data).toMatchObject({ mode: "page", lastSeq: 4, generation: 1, olderCursor: 3, newerCursor: null, inflight: [] });
    expect(latest.data.events.map((event: any) => [event.seq, event.kind, event.role, event.text, event.sender.type, event.channel.kind]))
      .toEqual([[3, "message", "user", "text-m3", "person", "feishu"], [4, "message", "assistant", "回复", "agent", "feishu"]]);
    const older = await t.api(`${root}/web/chats/${enc(chatId)}/events?before=3&limit=2`);
    expect(older.data).toMatchObject({ mode: "page", olderCursor: null, newerCursor: 2 });
    expect(older.data.events.map((event: any) => event.seq)).toEqual([1, 2]);
    const delta = await t.api(`${root}/web/chats/${enc(chatId)}/events?after=1&generation=1&limit=2`);
    expect(delta.data).toMatchObject({ mode: "delta", newerCursor: 3 });
    expect(delta.data.events.map((event: any) => event.seq)).toEqual([2, 3]);
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=3&generation=1`)).data).toMatchObject({ mode: "delta", newerCursor: null });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=1&generation=2`)).data).toMatchObject({ mode: "reset", reset: { reason: "generation_changed" }, events: [] });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=9&generation=1`)).data).toMatchObject({ mode: "reset", reset: { reason: "not_found" } });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=1&before=3`)).status).toBe(400);
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?limit=201`)).status).toBe(400);
    const read = await t.api(`${root}/web/chats/${enc(chatId)}/read`, "alice", "POST", { seq: 4 });
    expect(read.data).toEqual({ readSeq: 4, unread: 0 });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/read`, "alice", "POST", { seq: 1 })).data).toEqual({ readSeq: 4, unread: 0 });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}`)).data).toMatchObject({ chatId, readSeq: 4, members: [{ type: "person", id: personId(owner) }, { type: "agent", id: t.agent.id, name: "helper" }] });
  });
  it("is owner scoped, reports turn detail, observed chats and an oversized gap as reset", async () => {
    const t = await setup(), chatId = `dm:${t.agent.id}`, session = legacySession(t.agent.id, "owner-main");
    t.core.receive("feishu", t.message("m1"));
    t.core.receive("feishu", { ...t.message("g1"), scope: "group", groupId: "oc_group", sender: "ou_owner", mentions: { self: true, all: false } });
    await tick();
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events`, "bob")).data).toEqual({ error: "chat_not_found" });
    expect((await t.api(`${root}/web/chats`, "bob")).data.data).toEqual([]);
    const chats = (await t.api(`${root}/web/chats`)).data.data;
    const observed = chats.find((chat: any) => chat.kind === "observed");
    expect(observed).toMatchObject({ readOnly: true, lastSeq: 1, title: "feishu:group:oc_chat" });
    t.ledger.atomic(() => {
      t.ledger.ensureTurn({ turnId: "task-1", sessionKey: session, admission: "owner" });
      for (let index = 0; index < 1100; index++) t.ledger.append(session, { kind: "notice", role: "system", senderType: "system", senderId: "router", body: { text: `n${index}`, level: "info" } });
    });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/turns/task-1`)).data).toMatchObject({ turnId: "task-1", chatId, agentId: t.agent.id, state: "queued", runs: [] });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/turns/missing`)).status).toBe(404);
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=1&generation=1`)).data).toMatchObject({ mode: "reset", reset: { reason: "gap_too_large" } });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?limit=200`)).data.events).toHaveLength(200);
  });
  it("opens a DM chat idempotently for owned agents only", async () => {
    const t = await setup(), chatId = `dm:${t.agent.id}`;
    const first = await t.api(`${root}/web/chats/dm`, "alice", "POST", { agentId: t.agent.id });
    expect(first.data).toMatchObject({ chatId, kind: "dm", title: "helper", agentIds: [t.agent.id], lastSeq: 0, readOnly: false });
    expect((await t.api(`${root}/web/chats/dm`, "alice", "POST", { agentId: t.agent.id })).data).toEqual(first.data);
    expect((await t.api(`${root}/web/chats/dm`, "bob", "POST", { agentId: t.agent.id }))).toEqual({ status: 404, data: { error: "chat_not_found" } });
    expect((await t.api(`${root}/web/chats/dm`, "", "POST", { agentId: t.agent.id })).status).toBe(401);
  });
  it("authenticates every route", async () => {
    const t = await setup();
    for (const [method, path] of [["GET", "/me"], ["POST", "/socket-tickets"], ["GET", "/chats"], ["GET", `/chats/dm:${t.agent.id}`],
      ["GET", `/chats/dm:${t.agent.id}/events`], ["POST", `/chats/dm:${t.agent.id}/read`], ["GET", "/unknown"]] as const)
      expect((await t.api(`${root}/web${path}`, "", method, method === "POST" ? {} : undefined)).status).toBe(401);
  });
});

describe("owner event socket", () => {
  async function connect(t: Awaited<ReturnType<typeof setup>>) {
    const { ticket } = (await t.api(`${root}/web/socket-tickets`, "alice", "POST", {})).data;
    const socket = new WebSocket(`ws://127.0.0.1:${t.port}${root}/web/socket?ticket=${ticket}`);
    const frames: any[] = [];
    socket.addEventListener("message", (event) => frames.push(event.data === "pong" ? "pong" : JSON.parse(String(event.data))));
    await new Promise((resolve, reject) => { socket.addEventListener("open", resolve); socket.addEventListener("error", reject); });
    cleanup.push(() => socket.close());
    const wait = async (predicate: (frame: any) => boolean) => {
      for (let index = 0; index < 100 && !frames.some(predicate); index++) await new Promise((r) => setTimeout(r, 10));
      const found = frames.find(predicate); if (!found) throw new Error(`frame_not_received ${JSON.stringify(frames)}`); return found;
    };
    return { socket, frames, wait, ticket };
  }
  it("replays after a seq, goes live in order, streams, relays read markers and asks for a snapshot on a new generation", async () => {
    const t = await setup(), chatId = `dm:${t.agent.id}`, session = legacySession(t.agent.id, "owner-main");
    for (const id of ["m1", "m2", "m3"]) t.core.receive("feishu", t.message(id));
    await tick();
    const s = await connect(t);
    expect((await s.wait((frame) => frame.event === "hello")).data).toMatchObject({ heartbeatMs: 30000, limits: { maxReplayEvents: 500 } });
    s.socket.send(JSON.stringify({ type: "req", id: "1", method: "subscribe", params: { chats: [{ chatId, afterSeq: 1, generation: 1 }], index: true } }));
    expect(await s.wait((frame) => frame.type === "res")).toEqual({ type: "res", id: "1", ok: true, result: { chats: [{ chatId, mode: "delta", lastSeq: 3, generation: 1 }], errors: [] } });
    await s.wait((frame) => frame.event === "chat.event" && frame.data.seq === 3);
    t.core.receive("feishu", t.message("m4", "live"));
    const live = await s.wait((frame) => frame.event === "chat.event" && frame.data.seq === 4);
    expect(live.data).toMatchObject({ chatId, generation: 1, kind: "message", text: "live", sender: { type: "person" } });
    expect((await s.wait((frame) => frame.event === "chats.updated")).data).toMatchObject({ chatId, lastSeq: 4 });
    expect(s.frames.filter((frame) => frame.event === "chat.event").map((frame) => frame.data.seq)).toEqual([2, 3, 4]);
    t.ledger.stream(session, "task-1", "正在");
    expect((await s.wait((frame) => frame.event === "chat.stream")).data).toEqual({ chatId, turnId: "task-1", agentId: t.agent.id, state: "delta", text: "正在", afterSeq: 4 });
    s.socket.send("ping"); await s.wait((frame) => frame === "pong");
    await t.api(`${root}/web/chats/${enc(chatId)}/read`, "alice", "POST", { seq: 4 });
    expect((await s.wait((frame) => frame.event === "chat.read")).data).toEqual({ chatId, readSeq: 4, lastSeq: 4, generation: 1, unread: 0 });
    const text = "大".repeat(400000);
    const full = t.ledger.atomic(() => t.ledger.append(session, { kind: "message", role: "assistant", senderType: "agent", senderId: t.agent.id, body: { text } })).event;
    const frame = await s.wait(frame => frame.event === "chat.event" && frame.data.seq === full.seq);
    expect(frame.data).toEqual({ chatId, generation: 1, seq: full.seq, eventId: full.eventId, bodyRef: full.eventId });
    const page = (await t.api(`${root}/web/chats/${enc(chatId)}/events?after=4&generation=1`)).data;
    expect(page.events[0].text.length).toBe(text.length);
    t.ledger.atomic(() => t.ledger.purge(session));
    expect((await s.wait((frame) => frame.event === "snapshot_required")).data).toEqual({ chatId, reason: "generation_changed" });
    expect((await t.api(`${root}/web/chats/${enc(chatId)}/events?after=4&generation=1`)).data).toMatchObject({ mode: "reset", reset: { reason: "generation_changed" } });
  });
  it("rejects reused tickets and foreign chats, and resets subscriptions that are too far behind", async () => {
    const t = await setup(), chatId = `dm:${t.agent.id}`;
    t.core.receive("feishu", t.message("m1")); await tick();
    const s = await connect(t);
    await expect(new Promise((resolve, reject) => {
      const reused = new WebSocket(`ws://127.0.0.1:${t.port}${root}/web/socket?ticket=${s.ticket}`);
      reused.addEventListener("open", () => resolve("open")); reused.addEventListener("error", () => reject(new Error("rejected")));
    })).rejects.toThrow("rejected");
    // An unknown chat fails alone; the other chats of the same request are subscribed.
    s.socket.send(JSON.stringify({ type: "req", id: "1", method: "subscribe", params: { chats: [{ chatId: "dm:00000000-0000-4000-8000-000000000000" }, { chatId }] } }));
    expect(await s.wait((frame) => frame.id === "1")).toEqual({ type: "res", id: "1", ok: true, result: {
      chats: [{ chatId, mode: "live", lastSeq: 1, generation: 1 }], errors: [{ chatId: "dm:00000000-0000-4000-8000-000000000000", code: "chat_not_found" }] } });
    s.socket.send(JSON.stringify({ type: "req", id: "1b", method: "subscribe", params: { chats: Array.from({ length: 201 }, (_, index) => ({ chatId: `dm:a${index}` })) } }));
    expect(await s.wait((frame) => frame.id === "1b")).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    s.socket.send(JSON.stringify({ type: "req", id: "2", method: "subscribe", params: { chats: [{ chatId, afterSeq: 0, generation: 7 }] } }));
    expect((await s.wait((frame) => frame.id === "2")).result.chats[0].mode).toBe("reset");
    expect((await s.wait((frame) => frame.event === "snapshot_required")).data).toEqual({ chatId, reason: "generation_changed" });
    s.socket.send("{not json"); expect(await s.wait((frame) => frame.ok === false && frame.id === "")).toMatchObject({ error: { code: "invalid_request" } });
  });
});
