import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { createRouter, loadServiceConfig, type ServiceConfig } from "../src/server.js";
import { Host, until } from "./ledger-fixture.js";
import { digest } from "../src/execution/protocol.js";

/**
 * The full service as a product embeds it (createRouter, loadServiceConfig): the edge identity is the only owner login
 * and every owner flow works through the ledger. The operator environment is the one a deployment already has, including
 * the variables of the removed Matrix switch, which are ignored.
 */
const team = "https://example-team.cloudflareaccess.com", aud = "c".repeat(64), root = "/_agent-router/v1", enc = encodeURIComponent;
const owner = "@owner:example.test", origin = "https://mau.example.test";
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("pixels")]);
let counter = 0;
const ik = () => `mo${String(++counter).padStart(6, "0")}${"0".repeat(16)}`;

async function edge() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "k1", alg: "RS256", use: "sig" };
  const server: Server = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ keys: [jwk] })); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const certs = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/cdn-cgi/access/certs`);
  const token = await new SignJWT({ email: "owner@example.test", sub: "s-1", type: "app" }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(team).setAudience(aud).setIssuedAt().setExpirationTime("1h").sign(privateKey);
  return { certs, token };
}
/** Records every outbound request made through `fetch`. */
function recordFetch() {
  const urls: string[] = [], original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return original(input, init);
  });
  return urls;
}

async function boot(stateDir: string, overrides: Partial<ServiceConfig> = {}) {
  const keys = await edge();
  const edgeFile = join(stateDir, "..", `edge-${counter++}.json`);
  writeFileSync(edgeFile, JSON.stringify({ edgeIdentity: { provider: "cloudflare-access", teamDomain: team, audiences: [aud], owners: { "owner@example.test": owner } } }));
  cleanup.push(() => rmSync(edgeFile, { force: true }));
  // The operator environment of an existing deployment. `AGENT_SERVER_NAME` is the account namespace; `AGENT_MATRIX`
  // and the homeserver variables belonged to the removed Matrix switch and no longer mean anything.
  const env = { AGENT_SERVER_NAME: "example.test", AGENT_SERVICE_URL: `${origin}/_agent-router/v1`, AGENT_SERVICE_STATE: stateDir, AGENT_MATRIX: "off",
    MATRIX_HOMESERVER_URL: "https://matrix.example.test", MATRIX_AS_TOKEN_FILE: join(stateDir, "missing-as-token"),
    // The ledger switches of earlier releases are still set there; every ledger feature is always on, so they are ignored.
    AGENT_LEDGER_READ: "1", AGENT_LEDGER_SEND: "1", AGENT_LEDGER_CARDS: "1", AGENT_LEDGER_CONTROL: "1", AGENT_LEDGER_GROUPS: "1",
    AGENT_LEDGER_ATTACHMENTS: "1", AGENT_LEDGER_IDENTITY: "1", AGENT_EDGE_IDENTITY_FILE: edgeFile };
  const loaded = loadServiceConfig(env);
  expect(Object.keys(loaded).sort()).toEqual(["attachmentQuotaBytes", "blobStore", "edgeIdentity", "publicUrl", "serverName", "stateDir"].filter((key) => key in loaded));
  expect(loaded).toMatchObject({ serverName: "example.test" });
  // A product built against the previous release still passes the Matrix switch; it is an unknown key and has no effect.
  const config = { ...loaded, matrix: { enabled: false }, ...overrides } as ServiceConfig;
  const host = new Host();
  const router = createRouter(config, { hosts: { assertReady: () => {}, host: () => host, http: () => ({ request: async () => { throw new Error("unused"); } }) as never },
    dependencies: { edgeIdentityCerts: keys.certs } });
  const server = router.app.listen(0, "127.0.0.1");
  server.on("upgrade", (req, socket, head) => { if (!router.upgrade(req, socket, head)) socket.destroy(); });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const stop = async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await router.close(); };
  cleanup.push(stop);
  await router.start();
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = (extra: Record<string, string> = {}) => ({ "cf-access-jwt-assertion": keys.token, Origin: origin, "Content-Type": "application/json", ...extra });
  async function api(path: string, method = "GET", body?: unknown, extraHeaders: Record<string, string> = {}) {
    const response = await fetch(base + path, { method, headers: headers(extraHeaders), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) as any : null };
  }
  async function upload(bytes: Buffer, type: string, name: string) {
    const response = await fetch(`${base}${root}/web/attachments`, { method: "POST", body: new Blob([new Uint8Array(bytes)]),
      headers: { ...headers({ "Content-Type": type }), "X-File-Name": `UTF-8''${enc(name)}` } });
    return { status: response.status, data: await response.json() as any };
  }
  async function download(url: string) {
    const response = await fetch(base + url, { headers: { "cf-access-jwt-assertion": keys.token } });
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  }
  const events = async (chatId: string) => (await api(`${root}/web/chats/${enc(chatId)}/events?limit=200`)).data.events as any[];
  return { router, host, api, upload, download, events, base, certs: keys.certs.origin, stop };
}
async function withHost(t: Awaited<ReturnType<typeof boot>>, agent: { id: string }) {
  await t.router.connections.replaceHost(owner, agent.id, { binding: "fixture", runtimeId: "fixture", instanceName: "channel-host", instructions: "" });
}

describe("the Router service", () => {
  it("boots from the operator environment and serves DMs, cards, attachments and groups through the ledger", async () => {
    const urls = recordFetch();
    const stateDir = mkdtempSync(join(tmpdir(), "router-service-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const t = await boot(stateDir);
    expect((await fetch(`${t.base}/health/live`).then((r) => r.json()))).toEqual({ status: "ok", component: "agent-service" });
    const me = (await t.api(`${root}/web/me`)).data;
    expect(me).toMatchObject({ ownerId: owner, auth: { via: "edge", email: "owner@example.test" } });
    // The retired switches change nothing: there is no feature list to switch.
    expect(me.limits.features).toBeUndefined();
    expect((await t.api(`${root}/account`)).data).toEqual({ owner, personId: expect.stringMatching(/^prs_/), via: "edge", email: "owner@example.test" });

    const created = await t.api(`${root}/agents`, "POST", { name: "helper" });
    expect(created).toMatchObject({ status: 201, data: { name: "helper", status: "active", runtimeId: expect.stringMatching(/^@_ar_[0-9a-f]{32}:example\.test$/) } });
    expect(created.data).not.toHaveProperty("matrix");
    const helper = created.data, writer = (await t.api(`${root}/agents`, "POST", { name: "writer" })).data;
    await withHost(t, helper); await withHost(t, writer);

    // DM send and reply.
    const chatId = `dm:${helper.id}`;
    expect((await t.api(`${root}/web/chats/dm`, "POST", { agentId: helper.id })).data).toMatchObject({ chatId, readOnly: false });
    const sent = await t.api(`${root}/web/chats/${enc(chatId)}/messages`, "POST", { idempotencyKey: ik(), text: "你好" });
    expect(sent).toMatchObject({ status: 200, data: { status: "accepted", event: { kind: "message", text: "你好", channel: { kind: "web" } } } });
    const reply = (await until(() => t.events(chatId), (items) => items.some((event) => event.kind === "message" && event.role === "assistant")))
      .find((event) => event.role === "assistant");
    expect(reply).toMatchObject({ text: "回答-1", final: true, sender: { type: "agent", id: helper.id } });

    // A card answered through the web.
    t.host.plan = (_n, input) => input.input.includes("需要批准") ? [{ id: "a1", kind: "interaction", name: "item/commandExecution/requestApproval", input: { command: "make" } }] : [];
    await t.api(`${root}/web/chats/${enc(chatId)}/messages`, "POST", { idempotencyKey: ik(), text: "需要批准" });
    const card = (await until(() => t.events(chatId), (items) => items.some((event) => event.kind === "card"))).find((event) => event.kind === "card").card;
    expect(card).toMatchObject({ kind: "approval", status: "pending" });
    const answered = await t.api(`${root}/web/chats/${enc(chatId)}/cards/${enc(card.cardId)}/answer`, "POST", { idempotencyKey: ik(), choiceId: "0" });
    expect(answered).toMatchObject({ status: 200, data: { status: "accepted", card: { status: "approved" } } });
    expect(t.host.resolved).toEqual([expect.objectContaining({ callId: "a1", result: { decision: "accept" } })]);

    // An attachment: upload, send, the Host reads the bytes, the console downloads it.
    const uploaded = await t.upload(png, "image/png", "截图.png");
    expect(uploaded).toMatchObject({ status: 201, data: { attachmentId: expect.stringMatching(/^at_/) } });
    const withImage = await t.api(`${root}/web/chats/${enc(chatId)}/messages`, "POST", { idempotencyKey: ik(), text: "看图", attachments: [uploaded.data.attachmentId] });
    expect(withImage.data.event.attachments).toMatchObject([{ name: "截图.png", contentType: "image/png", size: png.length }]);
    const start = await until(() => t.host.starts.find((item) => item.input.includes("看图")), Boolean);
    expect(start.attachments?.map((item) => Buffer.from(item.data, "base64").equals(png))).toEqual([true]);
    expect(await t.download(withImage.data.event.attachments[0].url)).toMatchObject({ status: 200, body: png });

    // A native group: @all fans out to both agents, both reply in the room.
    const group = await t.api(`${root}/web/groups`, "POST", { idempotencyKey: ik(), title: "周报小组", agentIds: [helper.id, writer.id] });
    expect(group.status).toBe(201);
    const roomChat = group.data.chatId as string;
    const posted = await t.api(`${root}/web/chats/${enc(roomChat)}/messages`, "POST", { idempotencyKey: ik(), text: "@all 周报", mentions: { agentIds: [], all: true } });
    expect(posted.data.addressed.map((item: any) => item.state).sort()).toEqual(["queued", "queued"]);
    const room = await until(() => t.events(roomChat), (items) => items.filter((event) => event.kind === "message" && event.role === "assistant").length === 2);
    expect(new Set(room.filter((event) => event.role === "assistant").map((event) => event.agentId))).toEqual(new Set([helper.id, writer.id]));

    // Owners sign in through the edge identity only: a bearer token is not an account here.
    const bearer = await fetch(`${t.base}${root}/agents`, { headers: { Authorization: "Bearer some-token" } });
    expect({ status: bearer.status, body: await bearer.json() }).toEqual({ status: 401, body: { error: "account_login_required" } });
    // Matrix is not a connection kind, and its routes do not exist.
    expect(await t.api(`${root}/agents/${helper.id}/connections`, "POST", { kind: "matrix" })).toEqual({ status: 400, data: { error: "invalid_request" } });
    for (const [path, method] of [["/_matrix/app/v1/ping", "POST"], [`${root}/agents/${helper.id}/matrix`, "PUT"], [`${root}/agents/${helper.id}/gateway/health/ready`, "GET"],
      [`${root}/directory?address=${enc(helper.address)}`, "GET"]] as const)
      expect(await t.api(path, method, method === "GET" ? undefined : {}), path).toEqual({ status: 404, data: { error: "not_found" } });

    expect((await t.api(`${root}/agents/${writer.id}`, "DELETE")).status).toBe(204);

    // The service called nothing but the edge identity's key set.
    expect(urls.filter((url) => !url.startsWith(t.base) && !url.startsWith(t.certs))).toEqual([]);
  }, 60_000);
});
