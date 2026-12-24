import { dirname, resolve } from "node:path";
import { z } from "zod";
import { idSchema } from "./protocol.js";
import type { OpenClawRunRequest } from "../openclaw/session.js";
import {
  createNativeRuntime,
  type NativeRuntimeConfig,
} from "./native-runtimes.js";
import { permissionModes, permissionOptions, type NativePermissionMode } from "./permission-profiles.js";

const profileSchema = z
  .object({
    id: idSchema,
    permissionModes: z.array(z.enum(permissionModes)).optional(),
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
    agyProcessMode: z.enum(["single", "per-session"]).optional(),
    agyToolTransport: z.enum(["auto", "http", "stdio"]).optional(),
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
    questionInput: z.boolean().optional(),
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
      agy: ["agyProcessMode", "agyToolTransport", "command", "args", "env", "effort", "config", "additionalDirectories"],
      dsh: ["command", "args", "env", "effort", "config", "additionalDirectories"],
      pi: ["thinkingLevel", "toolApproval", "skillsDirectory"],
      hermes: ["command", "args", "env", "transport", "effort", "fastMode", "config"],
      openclaw: ["questionInput", "gatewayUrl", "gatewayTokenEnv", "sessionKey", "fastMode"],
    }[profile.kernel];
    for (const key of Object.keys(profile))
      if (
        ![
          "id",
          "permissionModes",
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

export const configSchema = z
  .object({
    stateDirectory: z.string().default(".agent-host"),
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(37420),
    allowedOrigins: z.array(z.string().url()).default([]),
    workspaceFiles: z.boolean().default(false),
    sessionRelayTools: z.array(idSchema).max(64).optional(),
    /** How long a native approval or question waits for a person to answer before it is closed as timed out. */
    runtimes: z.array(profileSchema).min(1),
  })
  .strict();

export function createConfiguredRuntimes(
  config: z.output<typeof configSchema>,
  filename: string,
) {
  const stateDirectory = resolve(dirname(filename), config.stateDirectory);
  function build(profile: RuntimeProfile, managedArgs: boolean) {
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
          ...(profile.kernel === "agy" && {
            agyLaunch: {
              processMode: profile.agyProcessMode,
              toolTransport: profile.agyToolTransport,
              runtimeId: profile.id,
              managedArgs,
            },
          }),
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
            questionInput: profile.questionInput,
            sessionKey: profile.sessionKey,
            token: profile.gatewayTokenEnv
              ? process.env[profile.gatewayTokenEnv]
              : undefined,
          },
        };
        break;
    }
    return createNativeRuntime(native, stateDirectory);
  }
  return config.runtimes.map(profile => {
    const base = build(profile, !profile.args);
    const modes = profile.permissionModes?.filter(mode => permissionOptions(profile, mode)) ?? [];
    if (!modes.length) return base;
    // Only launch-time policies get a separate process. A session never has two live owners.
    const launches = ["agy", "dsh", "hermes"].includes(profile.kernel);
    const sessions = new Map<string, { mode: NativePermissionMode | undefined; runtime: typeof base }>();
    const active = new Map<string, typeof base>();
    let notify: import("../agent.js").SessionNotificationHandler | undefined;
    function select(settings: import("../settings.js").SettingsSelection = {}) {
      const { permissionMode, ...rest } = settings;
      const mode = modes.find(item => item === permissionMode);
      if (permissionMode !== undefined && !mode) throw new Error("permission_mode_unavailable");
      const policy = mode && permissionOptions(profile, mode);
      if (policy?.config && rest.config) throw new Error("permission_config_locked");
      return { mode, policy, settings: rest };
    }
    const configured: typeof base = {
      ...base, permissionModes: modes,
      validateSettings(input) {
        return base.validateSettings?.(select(input).settings);
      },
      async *run(input) {
        const { mode, policy, settings } = select(input.settings);
        const id = input.sessionId;
        if (active.has(id)) throw new Error("session_busy");
        active.set(id, base);
        try {
          if (!launches) {
            yield* base.run({ ...input, settings, policy });
            return;
          }
          let slot = sessions.get(id);
          if (!slot || slot.mode !== mode) {
            await slot?.runtime.close();
            const runtime = build({ ...profile, ...policy } as RuntimeProfile, !profile.args);
            if (notify) runtime.setSessionNotificationHandler?.(notify);
            sessions.set(id, slot = { mode, runtime });
          }
          active.set(id, slot.runtime);
          yield* slot.runtime.run({ ...input, settings });
        } finally { active.delete(id); }
      },
      async close() { await Promise.all([base, ...Array.from(sessions.values(), s => s.runtime)].map(runtime => runtime.close())); },
    };
    if (base.steer) configured.steer = (session, text) => (active.get(session) ?? base).steer!(session, text);
    if (base.setSessionNotificationHandler) configured.setSessionNotificationHandler = handler => {
      notify = handler;
      base.setSessionNotificationHandler?.(handler);
      for (const { runtime } of sessions.values()) runtime.setSessionNotificationHandler?.(handler);
    };
    return configured;
  });
}
