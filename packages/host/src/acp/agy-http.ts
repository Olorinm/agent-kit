import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { promisify } from "node:util";
import type { HostToolBridge } from "./tools.js";
import { readJsonBody } from "./tool-bridge.js";

const run = promisify(execFile);

// AGY 1.5.32 saves even Authorization headers in session databases. Nothing in
// the MCP spec can be a bearer credential. Authenticate the live socket instead.
export async function ownsSocket(pid: number, socket: Socket) {
  if (process.platform !== "darwin" || socket.remoteAddress !== "127.0.0.1") return false;
  const pair = "n127.0.0.1:" + socket.remotePort + "->127.0.0.1:" + socket.localPort;
  try {
    const { stdout } = await run("/usr/sbin/lsof",
      ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"],
      { timeout: 3000, env: { PATH: "/usr/bin:/bin" } });
    return !socket.destroyed && stdout.split("\n").includes(pair);
  } catch { return false; }
}

type Turn = {
  bridge: HostToolBridge;
  calls: Map<string, { controller: AbortController; callId: string }>;
};
interface Route {
  listed: Promise<void>;
  markListed: () => void;
  tools: HostToolBridge["descriptors"];
  tag: string;
  active?: Turn;
  draining?: () => boolean;
  pending: Set<Promise<unknown>>;
}
const nonce = () => randomBytes(24).toString("hex");
const end = (res: ServerResponse, status: number) => { res.writeHead(status); res.end(); };

function stop(route: Route) {
  const turn = route.active;
  route.active = undefined;
  route.draining = turn?.bridge.draining?.() ? turn.bridge.draining : undefined;
  for (const call of turn?.calls.values() ?? []) call.controller.abort();
}

/** Exactly one authenticated AGY process generation owns this listener. */
export class AgyHttpBridge {
  private readonly routes = new Map<string, Route>();
  private readonly paths = new Map<string, string>();
  private readonly checks = new WeakMap<Socket, Promise<boolean>>();
  private readonly server = createServer((req, res) => {
    void this.handle(req, res).catch(() => {
      if (!res.headersSent) end(res, 500);
      else res.destroy();
    });
  });
  private address = "";
  private starting?: Promise<void>;
  private closed = false;
  constructor(private readonly pid: number, private readonly peer = ownsSocket) {}

  private async listen() {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.server.unref();
    this.server.keepAliveTimeout = 2000;
    const address = this.server.address();
    if (this.closed || !address || typeof address === "string") {
      this.server.close();
      throw new Error("agy_http_unavailable");
    }
    this.address = "127.0.0.1:" + address.port;
  }

  async prepare(input: { scope: string; bridge: HostToolBridge }) {
    if (this.closed) throw new Error("agy_http_closed");
    await (this.starting ??= this.listen());
    if (this.closed) throw new Error("agy_http_closed");
    let path = this.paths.get(input.scope);
    if (!path) {
      path = "/mcp/" + nonce();
      this.paths.set(input.scope, path);
      let markListed!: () => void;
      const listed = new Promise<void>(resolve => { markListed = resolve; });
      this.routes.set(path, { listed, markListed, tools: input.bridge.descriptors, tag: nonce(), pending: new Set() });
    }
    const route = this.routes.get(path)!;
    // An unconfirmed tool from a previous turn must never acquire new grants.
    if (route.pending.size || route.draining?.()) throw new Error("agy_http_tools_draining");
    if (JSON.stringify(route.tools) !== JSON.stringify(input.bridge.descriptors)) {
      if (route.active) throw new Error("agy_http_not_idle");
      route.tools = input.bridge.descriptors;
      route.listed = new Promise(resolve => { route.markListed = resolve; });
    }
    return {
      mcpServer: { type: "http", name: "agent-host", url: "http://" + this.address + path,
        headers: [{ name: "X-Agent-Host-Route", value: route.tag }] },
      toolsListed: route.listed,
      activate: (bridge: HostToolBridge) => {
        if (this.closed || route.active || route.pending.size || route.draining?.()) throw new Error("agy_http_not_idle");
        route.active = { bridge, calls: new Map() };
      },
      deactivate: (bridge: HostToolBridge) => {
        if (route.active?.bridge === bridge) stop(route);
      },
    };
  }

  close() {
    this.closed = true;
    for (const route of this.routes.values()) stop(route);
    this.paths.clear();
    this.routes.clear();
    if (this.server.listening) this.server.close();
    this.server.closeAllConnections();
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const route = this.routes.get(req.url ?? "");
    // Silent denials: AGY broadcasts roots changes even to retired targets.
    if (this.closed || req.headers.origin !== undefined || req.headers.host !== this.address ||
        !route || req.headers["x-agent-host-route"] !== route.tag) return end(res, 403);
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return end(res, 405); }
    const turn = route.active;
    let check = this.checks.get(req.socket);
    if (!check) {
      check = this.peer(this.pid, req.socket);
      this.checks.set(req.socket, check);
    }
    if (!await check || this.closed || res.destroyed) return end(res, 403);
    const body = await readJsonBody(req).catch(() => null);
    if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") return end(res, 400);
    if (this.closed || res.destroyed) return end(res, 403);
    if (body.method.startsWith("notifications/")) {
      if (body.method === "notifications/cancelled" && turn && turn === route.active) {
        const id = (body.params as { requestId?: unknown } | undefined)?.requestId;
        if (typeof id === "number" || typeof id === "string") turn.calls.get(JSON.stringify(id))?.controller.abort();
      }
      return end(res, 202);
    }
    if (typeof body.id !== "string" && typeof body.id !== "number") return end(res, 400);
    if (body.method === "tools/call" && (!turn || turn !== route.active)) return end(res, 409);
    const [{ Server }, { StreamableHTTPServerTransport }, { ListToolsRequestSchema, CallToolRequestSchema }] =
      await Promise.all([import("@modelcontextprotocol/sdk/server/index.js"),
        import("@modelcontextprotocol/sdk/server/streamableHttp.js"), import("@modelcontextprotocol/sdk/types.js")]);
    if (this.closed || res.destroyed) return end(res, 403);
    const server = new Server({ name: "agent-host", version: "1.0.0" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => {}); });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      res.once("finish", () => { if (res.statusCode === 200) route.markListed(); });
      return { tools: route.tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async request => {
      if (!turn || route.active !== turn || this.closed || res.destroyed) throw new Error("inactive_run");
      const key = JSON.stringify(body.id);
      let call = turn.calls.get(key);
      if (!call) {
        call = { controller: new AbortController(), callId: randomUUID() };
        turn.calls.set(key, call);
      }
      const { controller, callId } = call;
      res.once("close", () => { if (!res.writableFinished) controller.abort(); });
      controller.signal.throwIfAborted();
      // productToolBridge deduplicates each callId and verifies its signature.
      const result = turn.bridge.call(request.params.name, request.params.arguments ?? {}, callId, controller.signal);
      route.pending.add(result);
      try { return await result; }
      finally { route.pending.delete(result); }
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }
}
