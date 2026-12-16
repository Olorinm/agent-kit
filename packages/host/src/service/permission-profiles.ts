import type { z } from "zod";
type JsonObject = Record<string, z.core.util.JSONType>;

export const permissionModes = ["ask", "auto", "bypass"] as const;
export type NativePermissionMode = typeof permissionModes[number];

interface Profile {
  kernel: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  config?: JsonObject;
  native?: JsonObject;
  thread?: JsonObject;
  turn?: JsonObject;
  toolApproval?: boolean;
}

const skip = "--dangerously-skip-permissions";
function agyOptions(profile: Profile, mode: NativePermissionMode): Partial<Omit<Profile, "kernel">> | undefined {
  const args = profile.args ?? ["acp", "--process-per-session"];
  if (profile.command && /(?:^|\/)(?:ba|da|z)?sh$/.test(profile.command)) {
    // Opaque shell code cannot be edited as an argv array. Reuse an explicit final invocation only.
    if (mode !== "bypass" || !args[0]?.includes("c")) return undefined;
    const words = (args[1] ?? "").trim().split(/\s+/);
    const exec = words.indexOf("exec");
    if (exec < 0 || words[exec + 1] !== "agy" || words[exec + 2] !== "acp") return undefined;
    const prefix = words.slice(0, exec).join(" ");
    // Recognize simple environment assignments, including the documented credential-file launcher.
    if (prefix && !/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:[A-Za-z0-9_./:-]+|"\$\(cat [A-Za-z0-9_./-]+\)")(?: |$))+$/.test(prefix)) return undefined;
    const argv = words.slice(exec + 3);
    return argv.every(arg => /^[a-zA-Z0-9_./=:-]+$/.test(arg)) && argv.includes(skip) ? {} : undefined;
  }
  const filtered = args.filter(arg => arg !== skip && !arg.startsWith(skip + "="));
  const { mode: oldMode, ...config } = profile.config ?? {};
  return { args: [...filtered, mode === "bypass" ? skip : skip + "=false"],
    config: mode === "bypass" ? config : { ...config, mode: mode === "ask" ? "default" : "auto" } };
}

/** Native profile settings used by Host for an explicitly selected permission mode. */
export function permissionOptions(profile: Profile, mode: NativePermissionMode): Partial<Omit<Profile, "kernel">> | undefined {
  switch (profile.kernel) {
    case "codex": {
      const { permissions, approvalPolicy, approvalsReviewer, sandbox, ...thread } = profile.thread ?? {};
      const { permissions: turnPermissions, approvalPolicy: turnApproval, approvalsReviewer: turnReviewer, sandboxPolicy, ...turn } = profile.turn ?? {};
      return { thread: { ...thread, ...(mode === "bypass"
        ? { approvalPolicy: "never", sandbox: "danger-full-access" }
        : { approvalPolicy: "on-request", approvalsReviewer: mode === "ask" ? "user" : "auto_review", sandbox: "workspace-write" }) },
        ...(profile.turn && { turn }) };
    }
    case "claude":
      return { native: { ...profile.native, permissionMode: mode === "ask" ? "default" : mode === "auto" ? "auto" : "bypassPermissions",
        allowDangerouslySkipPermissions: mode === "bypass" } };
    case "kimi":
      return { config: { ...profile.config, mode: mode === "ask" ? "default" : mode === "auto" ? "auto" : "yolo" } };
    case "agy":
      return agyOptions(profile, mode);
    case "dsh":
      if (mode === "auto") return undefined;
      return { env: { ...profile.env, DSH_PERMISSION_MODE: mode === "ask" ? "workspace-write" : "danger-full-access" } };
    case "hermes":
      // Manual and smart approval change the shared Hermes profile. YOLO is a native session creation flag.
      return mode === "bypass" ? { env: { ...profile.env, HERMES_YOLO_MODE: "1" } } : undefined;
    case "pi":
      return mode === "auto" ? undefined : { toolApproval: mode === "ask" };
    default:
      return undefined;
  }
}

export function supportedPermissionModes(profile: Profile): NativePermissionMode[] {
  return permissionModes.filter(mode => permissionOptions(profile, mode) !== undefined);
}

/** Static adapter constraints for embedders. A native model menu and an
 * explicit deployment policy still narrow the available speed choices. */
export function kernelProfile(kernel: string | undefined) {
  const speeds: Record<string, (string | boolean)[]> = {
    codex: ["default", "priority", "fast", "ultrafast"], claude: [false, true],
    hermes: ["normal", "fast", "auto", "cold", "ultrafast"], openclaw: [false, true, "auto", "ultrafast"],
  };
  const values = kernel && speeds[kernel];
  return {
    // These adapters reuse a live tool connection across native forks.
    independentFork: kernel !== "hermes" && kernel !== "kimi",
    backgroundEvents: kernel === "codex" || kernel === "openclaw",
    speedSettings: Array.isArray(values) ? { [kernel === "codex" ? "serviceTier" : "fastMode"]: { values } } : undefined,
  };
}

/** Describes only the native runtime. Product and connector approvals are independent. */
export function permissionSemantics(kernel: string, mode: NativePermissionMode | "default") {
  if (mode === "default") return "runtime-policy";
  if (mode === "auto") return "native-auto-review";
  if (mode === "bypass") return kernel === "pi" ? "pi-tool-approval-off" : "native-bypass";
  return kernel === "pi" ? "pi-tool-approval" : kernel === "dsh" ? "workspace-write" : "on-request";
}
