import { createHash } from "node:crypto";
import { resolve } from "node:path";

const homes = new Set(["HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "HERMES_HOME", "PI_CODING_AGENT_DIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]);

/** Credentials, launch policy and executable discovery are not session storage. */
export function storageIdentity(cwd: string, options: { env?: unknown; endpoint?: unknown; sessionRoot?: unknown;
  url?: unknown; sessionKey?: unknown } = {}, root?: string, kernel?: string) {
  const environment = Object.entries(options.env ?? {}).filter(([name]) => homes.has(name)).sort();
  return identity({
    cwd: resolve(cwd), environment, endpoint: options.endpoint, sessionRoot: options.sessionRoot,
    gateway: options.url, sessionKey: options.sessionKey, root, kernel,
  });
}

// These kernels have persisted their own key formats. Changing a field or its order resets context.
export function piStorageIdentity(cwd: string, sessionRoot?: string) {
  return identity({ cwd, sessionRoot });
}

export function gatewayStorageIdentity(gateway: string, sessionKey: string) {
  return identity({ gateway, sessionKey });
}

function identity(fields: object) {
  return "storage:" + createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
