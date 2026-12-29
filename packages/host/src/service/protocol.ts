import { z } from "zod";
import type { AgentEvent, ProductToolResult } from "../agent.js";
import type { JsonValue } from "../types.js";
import type { AgentCapabilities } from "../capabilities.js";

/** Native JSON objects may contain undefined fields; the wire format cannot. */
export function wireJson(value: JsonValue) {
  return z.json().parse(JSON.parse(JSON.stringify(value)));
}

export const idSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/);
export const toolSchema = z
  .object({
    name: z.string().min(1).max(160),
    description: z.string().max(20_000),
    inputSchema: z.json(),
    outputSchema: z.record(z.string(), z.json()).optional(),
    annotations: z.object({
      title: z.string().optional(), readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(), openWorldHint: z.boolean().optional(),
    }).strict().optional(),
    namespace: z.string().min(1).max(160).optional(),
    deferLoading: z.boolean().optional(),
    timeoutMs: z.number().int().min(50).max(3_600_000).nullable().default(120_000),
  })
  .strict();
export type ToolDefinition = z.output<typeof toolSchema>;
export const attachmentSchema = z
  .object({
    name: z.string().min(1).max(255),
    mediaType: z.string().min(1).max(100),
    data: z
      .string()
      .max(42_000_000)
      .refine(
        (data) =>
          data.length % 4 === 0 &&
          !/[^A-Za-z0-9+/=]/.test(data) &&
          Buffer.from(data, "base64").toString("base64") === data,
        "invalid_base64",
      ),
  })
  .strict();
export type RunAttachment = z.infer<typeof attachmentSchema>;
export const streamFileSchema = z.object({
  attachmentId: z.string().regex(/^at_[0-9A-Z]{26}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(0).max(256 * 1024 ** 2),
  contentType: z.string().min(1).max(161),
  name: z.string().min(1).max(255),
}).strict();
const grant = z.string().regex(/^[a-f0-9]{48}$/);
const linkFilesSchema = z.object({
  send: z.boolean(), receive: z.boolean(),
  inputs: z.array(streamFileSchema.extend({ grantId: grant })).max(16), upload: grant.optional(),
}).strict();
export const outputIdsSchema = z.array(z.string().regex(/^at_[0-9A-Z]{26}$/)).max(16);
export const startRunSchema = z
  .object({
    sessionId: idSchema,
    runtimeId: idSchema,
    requestKey: z.string().min(1).max(500).optional(),
    instructions: z.string().max(200_000).default(""),
    turnInstructions: z.string().optional(),
    input: z.string().max(1_000_000),
    inputItems: z.array(z.record(z.string(), z.json())).max(1000).optional(),
    toolOutput: z.object({ name: z.string().min(1), namespace: z.string().optional(), output: z.json(), retain: z.boolean().optional() }).catchall(z.json()).optional(),
    workspaceAttachments: z.array(streamFileSchema).max(16).optional(),
    linkFiles: linkFilesSchema.optional(),
    attachments: z.array(attachmentSchema).max(30).default([]),
    context: z.union([z.string(), z.record(z.string(), z.json())]).optional(),
    tools: z.array(toolSchema).max(100).default([]),
    settings: z.record(z.string(), z.json()).optional(),
    mode: z.enum(["turn", "compact"]).default("turn"),
    timeoutMs: z.number().int().min(100).max(86_400_000).optional(),
    deadlineAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const files = value.linkFiles?.inputs ?? value.workspaceAttachments ?? [];
    if ((value.linkFiles && value.workspaceAttachments) || (files.length && (value.attachments.length || value.mode === "compact")) ||
        files.reduce((n, item) => n + item.size, 0) > 512 * 1024 ** 2)
      ctx.addIssue({ code: "custom", message: "invalid_file_batch" });
    if (value.toolOutput && (value.linkFiles || value.input.length || value.inputItems?.length || value.attachments.length || value.mode === "compact"))
      ctx.addIssue({ code: "custom", message: "tool_output_requires_standalone_turn" });
    if (
      new Set(value.tools.map((tool) => `${tool.namespace ?? ""}/${tool.name}`))
        .size !== value.tools.length
    )
      ctx.addIssue({ code: "custom", message: "duplicate_tool_name" });
    if (
      value.attachments.reduce(
        (size, item) => size + Buffer.byteLength(item.data, "base64"),
        0,
      ) >
      30 * 1024 * 1024
    )
      ctx.addIssue({ code: "custom", message: "attachments_too_large" });
    if (
      value.mode === "turn" &&
      !value.input.trim() &&
      !files.length && !value.attachments.length && !value.inputItems?.length && !value.toolOutput
    )
      ctx.addIssue({ code: "custom", message: "input_required" });
  });
export type StartRunInput = z.input<typeof startRunSchema>;
export type StartRun = z.output<typeof startRunSchema>;
export const outcomeSchema = z
  .object({
    status: z.enum(["completed", "cancelled", "failed"]),
    error: z.string().optional(),
    outcomeUnknown: z.boolean().optional(),
  })
  .strict();
export const runSchema = z
  .object({
    id: idSchema,
    sessionId: idSchema,
    runtimeId: idSchema,
    createdAt: z.string(),
    finishedAt: z.string().optional(),
    status: z.enum(["running", "completed", "cancelled", "failed"]),
    outcome: outcomeSchema.optional(),
    answer: z.string(),
    segments: z.array(z.object({ id: z.string(), text: z.string(), phase: z.literal("final_answer").optional() })).optional(),
    compacted: z.boolean().optional(),
    outputAttachmentIds: outputIdsSchema.optional(),
    outputAvailable: z.boolean(),
    sequence: z.number().int().nonnegative(),
    /** Highest sequence of a durable event dropped by the safety cap. */
    lostThrough: z.number().int().nonnegative().optional(),
    /** Highest sequence of a transient (superseded streaming) event dropped. */
    liveDroppedThrough: z.number().int().nonnegative().optional(),
  })
  .strict();
export type RunRecord = z.infer<typeof runSchema>;
export const sessionSchema = z
  .object({
    id: idSchema,
    runtimeId: idSchema,
    instructions: z.string(),
    tools: z.array(toolSchema),
    configurationKey: z.string(),
    nativeDeletedAt: z.string().optional(),
    /** Set on a session a host link started. */
    origin: z.literal("link").optional(),
    createdAt: z.string(),
  })
  .strict();
export type SessionRecord = z.infer<typeof sessionSchema>;
export const callSchema = z
  .object({
    id: idSchema,
    runId: idSchema,
    kind: z.enum(["tool", "interaction"]),
    name: z.string(),
    namespace: z.string().optional(),
    input: z.json(),
    nativeCallId: z.string().optional(),
    sessionId: z.string(),
    threadId: z.string(),
    turnId: z.string(),
    createdAt: z.string(),
    deadlineAt: z.string().nullable(),
    status: z.enum(["pending", "completed", "cancelled", "timed_out"]),
    result: z.json().optional(),
  })
  .strict();
export type PendingCall = z.infer<typeof callSchema>;
export const productResultSchema = z
  .object({
    success: z.boolean(),
    structuredContent: z.json().optional(),
    contentItems: z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("inputText"), text: z.string() }).strict(),
        z
          .object({ type: z.literal("inputImage"), imageUrl: z.string() })
          .strict(),
      ]),
    ),
  })
  .strict() satisfies z.ZodType<ProductToolResult>;
export type ServiceEvent =
  | AgentEvent
  | { type: "native.response"; runId: string; response: JsonValue | undefined };
export interface EventPage {
  events: Array<{ sequence: number; event: ServiceEvent }>;
  cursor: number;
  hasMore: boolean;
  /** Durable events before the cursor were lost. */
  historyTruncated: boolean;
  /** Transient streaming events before the cursor are gone; completed items supersede them. */
  liveGap: boolean;
}
/**
 * One model of a harness's own menu. `efforts`: the reasoning levels the harness states for the model, in its own
 * words; left out when it states nothing, and empty when it states that the model has none.
 */
export interface ModelOption {
  id: string;
  displayName?: string;
  efforts?: string[];
  defaultEffort?: string;
  /** Native values the owner permits for this model. false is an explicit standard-speed selection. */
  speeds?: (string | boolean)[];
  defaultSpeed?: string | boolean;
}
export interface RuntimeDescription {
  /** The base profile whose optional bypass this Host resolved. */
  permissionModes?: import("./permission-profiles.js").NativePermissionMode[];
  /** Model choices reported by the native harness for this runtime and provider configuration. */
  modelCatalog?: string[];
  /** The same models with the reasoning levels the harness states for each. */
  modelOptions?: ModelOption[];
  /** The key of `settings` that takes one of a model's `efforts` on this harness. */
  effortSetting?: string;
  /** The native per-turn key for modelOptions[].speeds. */
  speedSetting?: "serviceTier" | "fastMode";
  allowedSettings?: import("../settings.js").AllowedSettings;
  id: string;
  kernel: string;
  cwd: string;
  model?: string;
  controls: { steer: boolean; compact: boolean };
  capabilities: AgentCapabilities;
  inputs?: {
    attachments: boolean;
    images: "native" | "negotiated" | "workspace";
  };
  available: boolean;
  reason?: string;
}
export class HostError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
