import { existsSync } from "node:fs";

export type AgyLaunch = {
  processMode?: "single" | "per-session";
  toolTransport?: "auto" | "http" | "stdio";
  runtimeId?: string;
  /** Only the Host-generated argv may be changed. */
  managedArgs: boolean;
};

// Persist exactly the pre-optimization argv. Never normalize caller-supplied
// commands, directories, permission flags, environment or external MCP servers.
export function agyLaunch(logical: string[] | undefined, launch: AgyLaunch) {
  const identity = logical ?? ["acp", "--process-per-session"];
  const args = launch.managedArgs && launch.processMode === "single"
    ? identity.filter(arg => arg !== "--process-per-session") : identity;
  const processMode = args[0] !== "acp" ? "custom"
    : args.includes("--process-per-session") || args.includes("--process-per-session=true") ? "per-session" : "single";
  const http = processMode === "single" && process.platform === "darwin" && existsSync("/usr/sbin/lsof");
  return { identity, args, processMode, http };
}
