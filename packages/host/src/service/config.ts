import { dirname, resolve } from "node:path";
import { z } from "zod";
import { idSchema } from "./protocol.js";
import type { OpenClawRunRequest } from "../openclaw/session.js";
import {
  createNativeRuntime,
  type NativeRuntimeConfig,
} from "./native-runtimes.js";
const profileSchema = z
  .object({
    id: idSchema,
    bypassRuntimeId: idSchema.optional(),
    kernel: z.enum([
      "codex",
      "claude",
      "pi",
      "opencode",
      "kimi",
      "agy",
      "dsh",
      "hermes",
      "openclaw",
    ]),
    cwd: z.string().min(1),
    model: z.string().optional(),
    limits: z
      .object({
        model: z.array(z.string().min(1)).optional(),
        effort: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .optional(),
    transport: z.literal("acp").optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    thread: z.record(z.string(), z.json()).optional(),
    turn: z.record(z.string(), z.json()).optional(),
    nativeAccess: z.object({
      methods: z.union([z.literal("all"), z.array(z.string().min(1))]),
      notifications: z.union([z.literal("all"), z.array(z.string().min(1))]).optional(),
      requestTimeoutMs: z.number().int().min(100).max(3_600_000).optional(),
      callbackTimeoutMs: z.number().int().min(100).max(3_600_000).optional(),
      eventLimit: z.number().int().min(1).max(100_000).optional(),
    }).strict().optional(),
    endpoint: z.discriminatedUnion("type", [
      z.object({ type: z.literal("websocket"), url: z.url(), headers: z.record(z.string(), z.string()).optional() }).strict(),
      z.object({ type: z.literal("unix"), path: z.string().min(1) }).strict(),
    ]).optional(),
    initialization: z.record(z.string(), z.json()).optional(),
    gatewayUrl: z.url().optional(),
    sessionKey: z.string().min(1).optional(),
    gatewayTokenEnv: z.string().optional(),
    effort: z.string().optional(),
    fastMode: z
      .union([
        z.boolean(),
        z.enum(["fast", "normal", "auto", "cold", "ultrafast"]),
      ])
      .optional(),
    native: z.record(z.string(), z.json()).optional(),
    allowedSettings: z
      .record(
        z.string(),
        z
          .object({
            values: z.array(z.json()).min(1),
            description: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    toolApproval: z.boolean().optional(),
    additionalDirectories: z.array(z.string().min(1)).optional(),
    skillsDirectory: z.string().min(1).optional(),
    thinkingLevel: z
      .enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
      .optional(),
    config: z.record(z.string(), z.json()).optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const allowed = {
      codex: ["command", "args", "env", "thread", "turn", "nativeAccess", "endpoint", "initialization"],
      claude: ["command", "env", "native"],
      opencode: ["command", "args", "env", "effort", "config", "additionalDirectories"],
      kimi: ["command", "args", "env", "effort", "config", "additionalDirectories"],
      agy: ["command", "args", "env", "effort", "config", "additionalDirectories"],
      dsh: ["command", "args", "env", "effort", "config", "additionalDirectories"],
      pi: ["thinkingLevel", "toolApproval", "skillsDirectory"],
      hermes: ["command", "args", "env", "transport", "effort", "fastMode", "config"],
      openclaw: ["gatewayUrl", "gatewayTokenEnv", "sessionKey", "fastMode"],
    }[profile.kernel];
    for (const key of Object.keys(profile))
      if (
        ![
          "id",
          "bypassRuntimeId",
          "kernel",
          "cwd",
          "model",
          "allowedSettings",
          "limits",
          ...allowed,
        ].includes(key)
      )
        ctx.addIssue({
          code: "custom",
          message: `${key} is not supported by this ${profile.kernel} CLI profile`,
        });
    if (profile.kernel === "openclaw" && !profile.gatewayUrl)
      ctx.addIssue({ code: "custom", message: "OpenClaw requires gatewayUrl" });
    if (
      profile.gatewayUrl &&
      !["ws:", "wss:"].includes(new URL(profile.gatewayUrl).protocol)
    )
      ctx.addIssue({
        code: "custom",
        message: "OpenClaw gatewayUrl must use ws or wss",
      });
    if (profile.gatewayTokenEnv && !process.env[profile.gatewayTokenEnv])
      ctx.addIssue({
        code: "custom",
        message: "Configured Gateway token environment variable is empty",
      });
    if (
      profile.fastMode !== undefined &&
      ((profile.kernel === "hermes" && typeof profile.fastMode !== "string") ||
        (profile.kernel === "openclaw" &&
          typeof profile.fastMode === "string" &&
          !["auto", "ultrafast"].includes(profile.fastMode)))
    )
      ctx.addIssue({
        code: "custom",
        path: ["fastMode"],
        message: `Invalid native fastMode for ${profile.kernel}`,
      });
  });
type RuntimeProfile = z.output<typeof profileSchema>;

/** Expand an operator-selected bypass into native options before starting any kernel. */
function bypassProfile(base: RuntimeProfile, id: string): RuntimeProfile | undefined {
  switch (base.kernel) {
    case "codex": {
      // Codex rejects sandbox together with a named permissions profile. Turn-level
      // overrides would supersede the thread policy on both new and resumed sessions.
      const { permissions, ...thread } = base.thread ?? {};
      const variant = { ...base, id, thread: { ...thread, approvalPolicy: "never", sandbox: "danger-full-access" } };
      if (base.turn) {
        const { permissions, sandboxPolicy, approvalPolicy, ...turn } = base.turn;
        variant.turn = turn;
      }
      return variant;
    }
    case "claude":
      return { ...base, id, native: { ...base.native, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true } };
    case "agy": {
      const flag = "--dangerously-skip-permissions";
      const args = base.args ?? ["acp", "--process-per-session"];
      if (base.command && /(?:^|\/)(?:ba|da|z)?sh$/.test(base.command) && args[0]?.includes("c")) {
        // A shell launcher must already exec agy with the native flag.
        const invocation = args[1]?.match(/(?:^|\s)exec\s+agy\s+acp((?: [a-zA-Z0-9_./=:-]+)*)\s*$/);
        return invocation?.[1]?.trim().split(/\s+/).includes(flag) ? { ...base, id } : undefined;
      }
      return { ...base, id, args: args.includes(flag) ? args : [...args, flag] };
    }
    case "pi":
      return { ...base, id, toolApproval: false };
    default:
      return undefined;
  }
}

export const configSchema = z
  .object({
    stateDirectory: z.string().default(".agent-host"),
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(37420),
    allowedOrigins: z.array(z.string().url()).default([]),
    workspaceFiles: z.boolean().default(false),
    sessionRelayTools: z.array(idSchema).max(64).optional(),
    /** How long a native approval or question waits for a person to answer before it is closed as timed out. */
    interactionTimeoutMs: z.number().int().min(1_000).max(86_400_000).default(1_800_000),
    runtimes: z.array(profileSchema).min(1),
  })
  .strict()
  .transform((config, ctx) => {
    const ids = new Set(config.runtimes.map(profile => profile.id));
    const variants: (RuntimeProfile & { bypassOf: string })[] = [];
    const runtimes = config.runtimes.map(({ bypassRuntimeId, ...base }, index) => {
      if (bypassRuntimeId !== undefined) {
        if (ids.has(bypassRuntimeId)) {
          ctx.addIssue({ code: "custom", path: ["runtimes", index, "bypassRuntimeId"], message: "Duplicate runtime ID" });
        } else {
          ids.add(bypassRuntimeId);
          const variant = bypassProfile(base, bypassRuntimeId);
          if (variant) variants.push({ ...variant, bypassOf: base.id });
        }
      }
      return base;
    });
    return { ...config, runtimes: [...runtimes, ...variants] };
  });

export function createConfiguredRuntimes(
  config: z.output<typeof configSchema>,
  filename: string,
) {
  const stateDirectory = resolve(dirname(filename), config.stateDirectory);
  return config.runtimes.map((profile) => {
    const base = {
      id: profile.id,
      kernel: profile.kernel,
      cwd: resolve(dirname(filename), profile.cwd),
      model: profile.model,
      limits: profile.limits,
      allowedSettings: profile.allowedSettings,
    };
    const options = {
      command: profile.command,
      args: profile.args,
      env: profile.env,
    };
    let native: NativeRuntimeConfig;
    switch (profile.kernel) {
      case "codex":
        native = {
          ...base,
          kernel: "codex",
          options: { ...options, endpoint: profile.endpoint, initialization: profile.initialization },
          thread: profile.thread,
          turn: profile.turn,
          nativeAccess: profile.nativeAccess,
        };
        break;
      case "claude":
        native = {
          ...base,
          kernel: "claude",
          options: {
            command: profile.command,
            env: profile.env,
            native: profile.native,
          },
        };
        break;
      case "opencode":
      case "kimi":
      case "agy":
      case "dsh":
        native = {
          ...base,
          kernel: profile.kernel,
          options,
          effort: profile.effort,
          runOptions: { config: profile.config, additionalDirectories: profile.additionalDirectories?.map(path => resolve(dirname(filename), path)) },
        };
        break;
      case "pi":
        native = {
          ...base,
          kernel: "pi",
          toolApproval: profile.toolApproval,
          skillsDirectory: profile.skillsDirectory,
          runOptions: { thinkingLevel: profile.thinkingLevel },
        };
        break;
      case "hermes":
        native = { ...base, kernel: "hermes", options, reasoningEffort: profile.effort,
          fastMode: profile.fastMode as Extract<NativeRuntimeConfig, { kernel: "hermes" }>["fastMode"],
          runOptions: { config: profile.config } };
        break;
      case "openclaw":
        native = {
          ...base,
          kernel: "openclaw",
          fastMode: profile.fastMode as OpenClawRunRequest["fastMode"],
          options: {
            url: profile.gatewayUrl!,
            sessionKey: profile.sessionKey,
            token: profile.gatewayTokenEnv
              ? process.env[profile.gatewayTokenEnv]
              : undefined,
          },
        };
        break;
    }
    const runtime = createNativeRuntime(native, stateDirectory);
    if ("bypassOf" in profile && typeof profile.bypassOf === "string") runtime.bypassOf = profile.bypassOf;
    return runtime;
  });
}
