/** Integration support, independent of credentials, model access and live-probe evidence. */
export const kernels = [
  "codex",
  "claude",
  "pi",
  "opencode",
  "kimi",
  "agy",
  "dsh",
  "hermes",
  "openclaw",
] as const;
export type Kernel = (typeof kernels)[number];
export type IntegrationMode = "embedded" | "http";
export const capabilityNames = [
  "input.text",
  "input.images",
  "input.audio",
  "input.documents",
  "input.video",
  "input.attachments",
  "tools.product",
  "tools.images",
  "tools.structuredContent",
  "interactions.approval",
  "interactions.questions",
  "interactions.elicitation",
  "sessions.resume",
  "sessions.list",
  "sessions.history",
  "sessions.fork",
  "sessions.delete",
  "controls.cancel",
  "controls.steer",
  "controls.compact",
  "extensions.nativeOptions",
  "events.native",
  "sessions.read",
  "sessions.items",
  "sessions.metadata",
  "sessions.rename",
  "sessions.archive",
  "sessions.adopt",
  "input.nativeItems",
  "extensions.nativeRpc",
  "skills.native",
  "memory.native",
  "agents.native",
] as const;
export type CapabilityName = (typeof capabilityNames)[number];
export interface Capability {
  status: "supported" | "conditional" | "unsupported" | "unknown";
  reason?:
    | "host_not_integrated"
    | "native_not_supported"
    | "native_negotiation_required"
    | "configuration_required"
    | "runtime_not_declared";
  /** Conditions and native entry points are descriptive; no credentials are included. */
  details?: string;
}
export interface AgentCapabilities {
  version: 1;
  kernel: string;
  mode: IntegrationMode;
  features: Record<CapabilityName, Capability>;
}
const supported = (details?: string): Capability => ({
  status: "supported",
  ...(details ? { details } : {}),
});
const missing = (details?: string): Capability => ({
  status: "unsupported",
  reason: "host_not_integrated",
  ...(details ? { details } : {}),
});
/** Kernels that Host drives through the shared ACP adapter with their own negotiated capabilities. */
const acpKernels: readonly Kernel[] = ["opencode", "kimi", "agy", "dsh"];
const conditional = (
  reason: Capability["reason"],
  details: string,
): Capability => ({
  status: "conditional",
  reason,
  details,
});

/** Unknown custom runtimes must declare their own capabilities, regardless of their name. */
export function unknownCapabilities(
  kernel: string,
  mode: IntegrationMode,
): AgentCapabilities {
  return {
    version: 1,
    kernel,
    mode,
    features: Object.fromEntries(
      capabilityNames.map((name) => [
        name,
        { status: "unknown", reason: "runtime_not_declared" },
      ]),
    ) as AgentCapabilities["features"],
  };
}

/**
 * Describes the installed Host integration, without starting a Kernel or contacting a model.
 * "supported" means there is an implementation path, not that this model/account supports it.
 * Consult docs/kernel-support.md for exact native versions and verification evidence.
 */
export function getKernelCapabilities(
  kernel: Kernel,
  mode: IntegrationMode = "embedded",
): AgentCapabilities {
  if (!kernels.includes(kernel)) throw new Error(`unknown_kernel:${kernel}`);
  if (kernel === "hermes") return getHermesGatewayCapabilities(mode);
  const result = unknownCapabilities(kernel, mode);
  const f = result.features;
  for (const name of capabilityNames) f[name] = missing();
  for (const name of [
    "input.text",
    "tools.product",
    "sessions.resume",
    "controls.cancel",
    "events.native",
  ] as const)
    f[name] = supported();
  for (const name of [
    "sessions.list",
    "sessions.history",
    "sessions.fork",
    "sessions.delete",
  ] as const)
    f[name] = supported(
      "Native operations through agent.sessions; Host records remain separate.",
    );
  f["extensions.nativeOptions"] = supported(
    mode === "http"
      ? "Service-owner profiles configure native options; HTTP callers cannot supply executables or credentials."
      : "The native adapter retains its typed options and extension entry points.",
  );
  if (kernel === "codex")
    f["tools.structuredContent"] = conditional("native_negotiation_required",
      "Codex Code Mode requests structuredContent per call. Other calls receive contentItems.");
  if (kernel === "claude" || acpKernels.includes(kernel))
    f["tools.structuredContent"] = conditional("native_negotiation_required",
      "Host delivers outputSchema and object structuredContent over MCP. Consumption depends on the native client.");
  if (kernel === "codex") {
    for (const name of ["sessions.read", "sessions.items", "sessions.rename", "sessions.archive", "sessions.adopt", "input.nativeItems"] as const)
      f[name] = supported("Native Codex adapter and HTTP interface; actual method availability follows the installed app-server version.");
    f["sessions.metadata"] = conditional("native_negotiation_required",
      "thread/metadata/list requires a compatible Codex app-server. Turn metadata can be pending or unavailable.");
    f["extensions.nativeRpc"] = mode === "embedded" ? supported("Complete request/notification/server-request transport through connect().")
      : conditional("configuration_required", "Service-owner nativeAccess policy enables the full-duplex native extension.");
    f["skills.native"] = conditional("configuration_required", "Native discovery, config and skill input; files and enablement follow the selected runtime. HTTP management requires nativeAccess.");
    f["memory.native"] = conditional("configuration_required", "Native memory settings and experimental RPCs. Generation/use depend on native feature/configuration and isolation; HTTP management requires nativeAccess.");
    f["agents.native"] = conditional("configuration_required", "Native subagent execution. Product tools require multi_agent_v2 and multi_agent_v2_dynamic_tools; managed callbacks are scoped to verified descendants of the active run. Independent native threads use the native extension.");
    f["input.images"] = supported(
      "Native text/image/skill/mention input items.",
    );
    f["tools.images"] = supported("Native inputImage results.");
    for (const name of [
      "interactions.approval",
      "interactions.questions",
      "interactions.elicitation",
      "controls.steer",
      "controls.compact",
    ] as const)
      f[name] = supported();
  } else if (kernel === "claude") {
    f["sessions.read"] = supported("Native SDK session information.");
    f["sessions.rename"] = supported("Native SDK session title.");
    f["sessions.archive"] = conditional("configuration_required",
      "Requires local Claude transcripts. The SDK does not archive custom session stores.");
    for (const name of [
      "interactions.approval",
      "interactions.questions",
      "interactions.elicitation",
    ] as const)
      f[name] = supported();
    f["input.images"] = supported(
      "Native Claude image blocks for PNG, JPEG, GIF and WebP. HEIC, HEIF, TIFF and BMP are converted to PNG.",
    );
    f["controls.compact"] = supported(
      "Native /compact on the bound session; requires a compact_boundary receipt.",
    );
    f["controls.steer"] = supported(
      "Native streaming input with priority now; accepted input may be queued by Claude.",
    );
  } else if (kernel === "pi") {
    f["sessions.read"] = supported("Native session header and current name.");
    f["sessions.rename"] = supported("Pi session_info entry in the native transcript.");
    f["input.images"] = supported(
      "PiRunRequest.images forwards native image content.",
    );
    f["controls.steer"] = supported();
    f["controls.compact"] = supported();
    f["sessions.fork"] = supported(
      "Branches the native Pi session file.",
    );
    f["sessions.delete"] = {
      status: "unsupported",
      reason: "native_not_supported",
      details:
        "The coding-agent SessionManager has no public session delete operation.",
    };
    f["interactions.approval"] = conditional(
      "configuration_required",
      "The native tool_call hook asks the product when the HTTP profile enables toolApproval.",
    );
    f["interactions.questions"] = conditional(
      "configuration_required", "Pi extension dialogs use the product question handler.",
    );
  } else if (acpKernels.includes(kernel)) {
    if (kernel === "opencode")
      f["tools.product"] = conditional(
        "native_negotiation_required",
        "Native ACP MCP tools; OpenCode can omit newly registered tools from the first prompt while its tool catalog refreshes. ACP exposes no catalog-ready barrier; Host does not add hidden model turns or sleeps.",
      );
    f["input.images"] = conditional(
      "native_negotiation_required",
      "ACP initialize must advertise promptCapabilities.image.",
    );
    f["sessions.resume"] = conditional(
      "native_negotiation_required",
      "Requires native session/resume or session/load; resumeSessions must not be disabled.",
    );
    f["interactions.approval"] = supported(
      "Native ACP permission options and response IDs are preserved.",
    );
    for (const name of [
      "interactions.questions",
      "interactions.elicitation",
    ] as const)
      f[name] = conditional(
        "configuration_required",
        "Requires a native elicitation request and a configured product handler; embedded clients must advertise supported elicitation modes.",
      );
    if (kernel === "agy" || kernel === "opencode")
      f["controls.steer"] = conditional("native_negotiation_required", "The connected ACP server must accept steering during an active prompt.");
    if (kernel === "opencode" || kernel === "kimi")
      f["controls.compact"] = conditional(
        "configuration_required",
        kernel === "kimi"
          ? "Configure compaction: 'kimi'; requires an existing binding and a confirmed native /compact receipt."
          : "Configure compaction: 'opencode'; OpenCode 2 uses native ACP /compact with a completion receipt.",
      );
    if (kernel === "agy")
      f["controls.compact"] = conditional(
        "configuration_required",
        "Native /compact requires an existing session and local read access to its Antigravity transcript to verify a new completed checkpoint.",
      );
    if (kernel === "agy")
      f["interactions.approval"] = supported(
        "Native ACP permission options and response IDs are preserved. The native mode (config.mode) and --dangerously-skip-permissions decide what Antigravity asks.",
      );
  } else {
    f["input.images"] = supported(
      "Native OpenClaw Gateway attachments carry inline image bytes.",
    );
    f["tools.product"] = conditional(
      "configuration_required",
      "Requires a local OpenClaw Gateway and the bundled product-tool plugin.",
    );
    f["controls.compact"] = supported("Requires a native compaction receipt.");
    f["controls.steer"] = conditional(
      "native_negotiation_required",
      "Gateway chat.send delivers input with queueMode 'steer' while Host observes the original run.",
    );
    f["interactions.approval"] = conditional(
      "configuration_required",
      "Gateway exec approval events require operator.approvals scope and session correlation.",
    );
    f["interactions.questions"] = conditional("configuration_required",
      "Enable questionInput for correlated, non-secret Gateway question.requested events and question.resolve.");
  }
  if (acpKernels.includes(kernel))
    for (const name of [
      "sessions.list",
      "sessions.fork",
      "sessions.history",
      "sessions.delete",
    ] as const)
      f[name] = conditional(
        "native_negotiation_required",
        "Requires the corresponding ACP session capability (history uses loadSession). Inspect runtime discovery for the selected native implementation.",
      );
  if (kernel === "kimi")
    f["sessions.delete"] = conditional(
      "native_negotiation_required",
      "Requires ACP sessionCapabilities.delete.",
    );
  if (kernel === "openclaw")
    f["sessions.fork"] = conditional(
      "native_negotiation_required",
      "Requires Gateway sessions.fork and a native entryId; inspect the connected Gateway methods.",
    );
  for (const name of ["input.audio", "input.documents", "input.video"] as const)
    f[name] = {
      status: "unsupported",
      reason: "native_not_supported",
      details:
        "The pinned native prompt interface has no matching inline content type; HTTP still preserves the file bytes in the workspace.",
    };
  if (kernel === "codex")
    f["input.audio"] = conditional(
      "configuration_required",
      "Native audio/localAudio input items. The selected native model must declare audio in model/list inputModalities; Codex omits audio content for models without it.",
    );
  if (kernel === "claude")
    f["input.documents"] = supported("Native PDF document content blocks.");
  if (acpKernels.includes(kernel)) {
    f["input.audio"] = conditional(
      "native_negotiation_required",
      "ACP promptCapabilities.audio; otherwise the original file remains available.",
    );
    f["input.documents"] = conditional(
      "native_negotiation_required",
      kernel === "kimi"
        ? "ACP embeddedContext accepts text resources. Kimi drops binary blobs, so Host rejects them explicitly; the original file remains available in the workspace."
        : "ACP promptCapabilities.embeddedContext preserves embedded resource bytes.",
    );
  }
  if (kernel === "openclaw")
    for (const name of [
      "input.audio",
      "input.documents",
      "input.video",
    ] as const)
      f[name] = conditional(
        "configuration_required",
        "Native Gateway attachment pipeline; configured models and native media tools determine interpretation.",
      );
  if (kernel !== "codex")
    f["tools.images"] = supported(
      kernel === "pi"
        ? "Inline image data URIs are native image content. External URLs are explicitly rejected."
        : "Inline image data URIs are MCP image content. External URLs remain explicit resource links; they are not fetched.",
    );
  const nativeUnavailable: Partial<Record<Kernel, Array<CapabilityName>>> = {
    pi: ["interactions.elicitation"],
    kimi: ["controls.steer"],
    dsh: [
      "controls.steer", "controls.compact", "sessions.history", "sessions.fork",
      "sessions.delete", "interactions.questions", "interactions.elicitation",
      "input.audio", "input.documents",
    ],
    hermes: ["interactions.elicitation"],
    openclaw: ["interactions.elicitation"],
  };
  for (const feature of nativeUnavailable[kernel] ?? [])
    f[feature] = {
      status: "unsupported",
      reason: "native_not_supported",
      details:
        "The pinned native interface has no corresponding request/control operation. Product tools or native extension hooks remain available; Host does not simulate this feature.",
    };
  if (mode === "http") {
    f["input.attachments"] = supported(
      "Bounded binary attachments are saved in the selected runtime workspace. This does not imply model interpretation of every file type.",
    );
    if (kernel === "opencode" || kernel === "kimi")
      f["controls.compact"].details +=
        " The service selects the matching native compaction path.";
  }
  return result;
}

export function getHermesGatewayCapabilities(
  mode: IntegrationMode = "embedded",
): AgentCapabilities {
  const result = getKernelCapabilities("opencode", mode);
  result.kernel = "hermes";
  const f = result.features;
  for (const name of [
    "sessions.resume",
    "sessions.list",
    "sessions.history",
    "sessions.fork",
  ] as const)
    f[name] = {
      status: "conditional",
      reason: "native_negotiation_required",
      details:
        "Hermes canonical Gateway via official ACP; requires the corresponding native resume/load/list/fork capability. Closing the viewer does not stop the shared Gateway.",
    };
  for (const name of ["sessions.delete", "controls.steer"] as const)
    f[name] = {
      status: "unsupported",
      reason: "native_not_supported",
      details: "Hermes ACP does not expose this native operation.",
    };
  f["controls.compact"] = {
    status: "unsupported",
    reason: "host_not_integrated",
    details:
      "Native /compress executes through ACP, but its end_turn response omits the compression receipt. The Host cannot confirm a completed compaction.",
  };
  f["tools.product"] = {
    status: "conditional",
    reason: "native_negotiation_required",
    details:
      "Official ACP editor MCP attachment; Hermes requires canonical acp-editor-policy-v1 and acp-session-mcp-v1 on resume. Restart continuation requires a stable MCP specification, supplied by the HTTP service's private connection-file bridge or an embedded toolBridgeProvider. Execution stays in the daemon.",
  };
  for (const name of ["input.audio", "input.documents"] as const)
    f[name] = {
      status: "unsupported",
      reason: "native_not_supported",
      details:
        "Hermes ACP advertises image input, but no audio or embedded-resource prompt capability. Files remain available in the workspace.",
    };
  f["extensions.nativeOptions"] = {
    status: "supported",
    details:
      "Hermes ACP selects models and negotiates edit policy, reasoning effort and service tier from the session menu. Provider configuration belongs to the Gateway.",
  };
  return result;
}
