import { execFile } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile, readlink } from "node:fs/promises";
import { get } from "node:http";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
/** Verify the accepted socket, not just the listening port. A port can change hands after a PID check. */
async function ownsPeer(pid: number, socket: Socket, remaining: number) {
  if (process.platform === "darwin") {
    const pair = `n127.0.0.1:${socket.remotePort}->127.0.0.1:${socket.localPort}`;
    const { stdout } = await run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"],
      { timeout: Math.min(3000, remaining), env: { PATH: "/usr/bin:/bin" } });
    return stdout.split("\n").includes(pair);
  }
  if (process.platform === "linux") {
    const address = (port: number) => "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
    const table = await readFile(`/proc/${pid}/net/tcp`, "utf8");
    const inode = table.split("\n").map(line => line.trim().split(/\s+/)).find(row =>
      row[1] === address(socket.remotePort!) && row[2] === address(socket.localPort!) && row[3] === "01")?.[9];
    if (!inode) return false;
    const directory = `/proc/${pid}/fd`;
    for (const fd of await readdir(directory))
      if (await readlink(directory + "/" + fd).catch(() => "") === `socket:[${inode}]`) return true;
  }
  return false;
}

/** Only the verified peer on this very connection can receive the persisted bearer. */
export async function nativeHealth(pid: number, port: number, tokenFile: string) {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  const deadline = Date.now() + 5000;
  const timeout = setTimeout(() => socket.destroy(new Error("native_health_timeout")), 5000).unref();
  try {
    await once(socket, "connect");
    // connect() completes before the server necessarily calls accept(). In that window lsof
    // can also exit with status 1. Never reconnect or write to an unverified socket.
    for (;;) {
      const remaining = deadline - Date.now();
      if (socket.destroyed || remaining <= 0) return false;
      if (await ownsPeer(pid, socket, remaining).catch(() => false)) break;
      if (socket.destroyed) return false;
      await delay(Math.min(25, Math.max(0, deadline - Date.now())));
    }
    const token = (await readFile(tokenFile, "utf8")).trim();
    if (!token || socket.destroyed) return false;
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      get({ host: "127.0.0.1", port, path: "/v1/health", createConnection: () => socket,
        headers: { authorization: "Bearer " + token, connection: "close" } }, resolve).once("error", reject);
    });
    if (response.statusCode !== 200) return false;
    let body = "";
    for await (const chunk of response) {
      body += chunk;
      if (body.length > 65536) return false;
    }
    const health = JSON.parse(body);
    return health.ok === true && health.protocolVersion === 1;
  } catch { return false; }
  finally { clearTimeout(timeout); socket.destroy(); }
}
